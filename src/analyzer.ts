import {
  type Caption, type Glossary, type CatalogEntry, type SegmentAnalysis,
  type Language, type AnalysisReport, type IssueCode, type Finding, type Span,
  type Mention, type Quantity, type SegmentPair,
  contains, spanOf, fail, compareSpans, flatUnique,
} from './model.js';
import { TermMatcher, incompatiblePairs } from './glossary.js';
import { segment } from './text.js';
import { quantities, compareQuantities, equivalent } from './quantities.js';
import { align } from './alignment.js';
import { digest } from './signature.js';

interface FindingInput {
  code: IssueCode;
  severity: Finding['severity'];
  message: string;
  source?: Span[];
  target?: Span[];
  related?: string[];
}

class Findings {
  private readonly items = new Map<string, Finding>();

  add(input: FindingInput): void {
    const source = (input.source || []).map(spanOf).sort(compareSpans);
    const target = (input.target || []).map(spanOf).sort(compareSpans);
    const related = flatUnique(input.related || []).sort();
    const id = digest({ code: input.code, source, target, related }).slice(0, 24);
    this.items.set(id, {
      id,
      code: input.code,
      severity: input.severity,
      message: input.message,
      source,
      target,
      related,
    });
  }

  result(): Finding[] {
    return [...this.items.values()].sort((a, b) =>
      Number(b.severity === 'blocking') - Number(a.severity === 'blocking')
      || (a.source[0]?.start ?? Infinity) - (b.source[0]?.start ?? Infinity)
      || (a.target[0]?.start ?? Infinity) - (b.target[0]?.start ?? Infinity)
      || a.id.localeCompare(b.id));
  }
}

function scan(text: string, language: Language, matcher: TermMatcher): SegmentAnalysis {
  const sentences = segment(text, language);
  if (!sentences.length) {
    fail('NO_SENTENCES', '文案没有可分析的句段');
  }
  const terms = matcher.analyze(sentences, language);
  return {
    sentences,
    mentions: terms.matches,
    ambiguities: terms.ambiguities,
    quantities: sentences.flatMap(sentence => quantities(sentence, language)),
  };
}

function group<T extends Span>(items: T[], analysis: SegmentAnalysis, indices: number[]): T[] {
  return items.filter(item =>
    indices.some(index => contains(analysis.sentences[index], item)));
}

function mentionSet(mentions: Mention[]): Set<string> {
  return new Set(mentions.map(item => item.concept));
}

function getMentions(mentions: Mention[], concept: string): Span[] {
  return mentions.filter(mention => mention.concept === concept);
}

function checkAmbiguities(result: Findings, analysis: SegmentAnalysis, side: 'source' | 'target'): void {
  for (const item of analysis.ambiguities) {
    result.add({
      code: 'ambiguous-term',
      severity: 'blocking',
      message: `表达“${item.text}”对应多个术语，需要确定实际含义`,
      [side]: [item],
      related: item.concepts,
    });
  }
}

function checkCatalog(result: Findings, source: SegmentAnalysis, catalog: CatalogEntry): void {
  const concepts = mentionSet(source.mentions);
  for (const id of catalog.requiredConcepts) {
    if (!concepts.has(id)) {
      result.add({
        code: 'catalog-source-mismatch',
        severity: 'blocking',
        message: `原文未表达商品要求的术语 ${id}`,
        related: [id],
      });
    }
  }
  for (const mention of source.mentions) {
    if (!catalog.allowedConcepts.includes(mention.concept)) {
      result.add({
        code: 'catalog-source-mismatch',
        severity: 'blocking',
        message: `原文表达了不属于本商品的术语 ${mention.concept}`,
        source: [mention],
        related: [mention.concept],
      });
    }
  }
  const unused = new Set(source.quantities.map((_, index) => index));
  for (const value of catalog.quantities) {
    const match = source.quantities.findIndex((q, index) =>
      unused.has(index) && q.kind === value.kind && equivalent(q.normalized, value.value));
    if (match >= 0) {
      unused.delete(match);
    } else {
      result.add({
        code: 'catalog-source-mismatch',
        severity: 'blocking',
        message: `原文没有符合商品约束 ${value.slot} 的数量表达`,
        source: source.quantities.filter(q => q.kind === value.kind),
        related: [value.slot],
      });
    }
  }
}

function checkConflict(
  result: Findings,
  source: SegmentAnalysis,
  target: SegmentAnalysis,
  glossary: Glossary,
): void {
  for (const pair of incompatiblePairs(glossary, mentionSet(source.mentions))) {
    result.add({
      code: 'incompatible-term',
      severity: 'blocking',
      message: '原文同时表达不相容的术语 ' + pair.join(' / '),
      source: source.mentions.filter(m => pair.includes(m.concept)),
      related: pair,
    });
  }
  for (const pair of incompatiblePairs(glossary, mentionSet(target.mentions))) {
    result.add({
      code: 'incompatible-term',
      severity: 'blocking',
      message: '译文同时表达不相容的术语 ' + pair.join(' / '),
      target: target.mentions.filter(m => pair.includes(m.concept)),
      related: pair,
    });
  }
}

function checkConcepts(result: Findings, source: Mention[], target: Mention[], catalog: CatalogEntry,
                       glossary: Glossary): void {
  const left = mentionSet(source);
  const right = mentionSet(target);
  const names = new Map(glossary.concepts.map(c => [c.id, c.label]));
  const required = new Set([
    ...catalog.requiredConcepts,
    ...glossary.concepts.filter(c => c.required).map(c => c.id),
  ]);
  for (const id of left) {
    if (!right.has(id)) {
      result.add({
        code: 'missing-term',
        severity: required.has(id) ? 'blocking' : 'warning',
        message: `译文未保留原文术语“${names.get(id)}”`,
        source: getMentions(source, id),
        related: [id],
      });
    }
  }
  for (const id of right) {
    if (!left.has(id) || !catalog.allowedConcepts.includes(id)) {
      result.add({
        code: 'unexpected-term',
        severity: 'blocking',
        message: `译文增加了原对应文案或商品中没有的术语“${names.get(id)}”`,
        target: getMentions(target, id),
        related: [id],
      });
    }
  }
}

function checkQuantities(result: Findings, source: Quantity[], target: Quantity[]): void {
  const comparison = compareQuantities(source, target);
  for (const [left, right] of comparison.changed) {
    result.add({
      code: 'quantity-changed',
      severity: 'blocking',
      message: `“${left.text}”与“${right.text}”的规范数量不同`,
      source: [left],
      target: [right],
      related: [left.kind],
    });
  }
  for (const left of comparison.missing) {
    result.add({
      code: 'quantity-missing',
      severity: 'blocking',
      message: `译文缺少数量表达“${left.text}”`,
      source: [left],
      related: [left.kind],
    });
  }
  for (const right of comparison.unexpected) {
    result.add({
      code: 'quantity-unexpected',
      severity: 'blocking',
      message: `译文新增数量表达“${right.text}”`,
      target: [right],
      related: [right.kind],
    });
  }
}

function checkAlignment(
  result: Findings, pair: SegmentPair,
  source: SegmentAnalysis, target: SegmentAnalysis,
): void {
  const left = pair.source.map(i => source.sentences[i]);
  const right = pair.target.map(i => target.sentences[i]);
  if (!right.length) {
    result.add({ code: 'unaligned-source', severity: 'blocking',
      message: '原文句段未匹配到译文', source: left });
  } else if (!left.length) {
    result.add({ code: 'unaligned-target', severity: 'blocking',
      message: '译文句段未匹配到原文', target: right });
  } else if (pair.similarity < 0.55) {
    result.add({ code: 'weak-alignment', severity: 'warning',
      message: '句段缺少充分的术语和数量对应证据，需要人工确认',
      source: left, target: right });
  }
}

export class Analyzer {
  private readonly matcher: TermMatcher;
  private readonly catalog: Map<string, CatalogEntry>;

  constructor(readonly glossary: Glossary, catalog: CatalogEntry[]) {
    this.matcher = new TermMatcher(glossary);
    this.catalog = new Map(catalog.map(item => [item.id, item]));
  }

  product(productId: string): CatalogEntry {
    const product = this.catalog.get(productId);
    if (!product) {
      fail('UNKNOWN_PRODUCT', '商品未登记: ' + productId);
    }
    return product;
  }

  scanText(text: string, language: Language): SegmentAnalysis {
    return scan(text, language, this.matcher);
  }

  analyze(caption: Caption): AnalysisReport {
    const product = this.product(caption.productId);
    const source = scan(caption.sourceText, caption.sourceLanguage, this.matcher);
    const target = scan(caption.targetText, caption.targetLanguage, this.matcher);
    const alignment = align(source, target);
    const result = new Findings();
    checkAmbiguities(result, source, 'source');
    checkAmbiguities(result, target, 'target');
    checkCatalog(result, source, product);
    checkConflict(result, source, target, this.glossary);
    for (const pair of alignment.pairs) {
      checkAlignment(result, pair, source, target);
      checkConcepts(result, group(source.mentions, source, pair.source),
        group(target.mentions, target, pair.target), product, this.glossary);
      checkQuantities(result, group(source.quantities, source, pair.source),
        group(target.quantities, target, pair.target));
    }
    const findings = result.result();
    const report = {
      glossaryVersion: this.glossary.version,
      source,
      target,
      alignment,
      findings,
    };
    return {
      fingerprint: digest({ caption, glossary: this.glossary, product, report }),
      ...report,
    };
  }
}
