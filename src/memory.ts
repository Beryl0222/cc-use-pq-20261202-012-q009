import { randomUUID } from 'node:crypto';
import {
  type Analyzer,
} from './analyzer.js';
import { equivalent } from './quantities.js';
import { nonPunctuationLength } from './text.js';
import { digest } from './signature.js';
import {
  type CatalogEntry, type CitationRecord, type CaptionDocument, type FragmentSource,
  type Glossary, type Language, type Quantity, type SegmentAnalysis,
  type State, type TermAmbiguity,
  asId, asLanguage, asText, fail, flatUnique, contains,
} from './model.js';

export interface SearchRequest {
  productId: string;
  sourceLanguage: Language;
  targetLanguage: Language;
  sourceText: string;
}

export interface FragmentConflict {
  code:
    | 'glossary-drift'
    | 'term-ambiguity'
    | 'term-meaning-drift'
    | 'disallowed-concept'
    | 'quantity-changed'
    | 'quantity-missing'
    | 'quantity-unexpected'
    | 'quantity-role-mismatch'
    | 'uncovered-concept'
    | 'insufficient-evidence';
  severity: 'blocking' | 'warning';
  message: string;
  related: string[];
}

export type ApplicabilityVerdict = 'reusable' | 'rewrite' | 'uncertain';

export interface Applicability {
  verdict: ApplicabilityVerdict;
  conflicts: FragmentConflict[];
  sharedConcepts: string[];
  residualConcepts: string[];
  confirmedQuantities: { kind: string; normalized: number }[];
  changedQuantities: { kind: string; historical: number; current: number }[];
  currentGlossaryVersion: string;
  recheckedAt: string;
}

export interface FragmentCandidate {
  candidateId: string;
  score: number;
  source: FragmentSource;
  sharedConcepts: string[];
  residualConcepts: string[];
  applicability: Applicability;
  note: string;
}

export interface CitationCheck {
  citation: CitationRecord;
  sourceResolvable: boolean;
  stillApplied: boolean;
  supersededBy: { version: number; publishedAt: string } | null;
  applicability: Applicability;
  overlappingBlockingFindings: { id: string; code: string; message: string }[];
  conflicts: FragmentConflict[];
}

interface WindowFeatures {
  text: string;
  concepts: Set<string>;
  ambiguities: TermAmbiguity[];
  quantities: Quantity[];
  tokenKeys: string[];
  length: number;
}

interface CorpusFragment {
  source: FragmentSource;
  historicalSource: WindowFeatures;
  historicalTarget: WindowFeatures;
  historicalConcepts: Set<string>;
}

const REUSE_NOTE = '历史发布状态仅证明该片段当时通过校对，不构成当前商品与词表下的正确性证明；采纳后仍须对整篇新文案重新校对。';
const MIN_SCORE = 0.3;
const MAX_CANDIDATES = 12;

function windowFromAnalysis(analysis: SegmentAnalysis, indices: number[]): WindowFeatures {
  const sentences = indices.map(i => analysis.sentences[i]).filter(s => s !== undefined);
  const concepts = new Set<string>();
  const quantities: Quantity[] = [];
  const tokenKeys: string[] = [];
  const ambiguities: TermAmbiguity[] = [];
  for (const sentence of sentences) {
    for (const mention of analysis.mentions) {
      if (contains(sentence, mention)) {
        concepts.add(mention.concept);
      }
    }
    for (const ambiguity of analysis.ambiguities) {
      if (contains(sentence, ambiguity)) {
        ambiguities.push(ambiguity);
      }
    }
    for (const quantity of analysis.quantities) {
      if (contains(sentence, quantity)) {
        quantities.push(quantity);
      }
    }
    for (const token of sentence.tokens) {
      if (token.kind !== 'punctuation') {
        tokenKeys.push(token.key);
      }
    }
  }
  return {
    text: sentences.map(s => s.text).join(' '),
    concepts,
    ambiguities,
    quantities,
    tokenKeys,
    length: sentences.reduce((total, s) => total + nonPunctuationLength(s.tokens), 0),
  };
}

function jaccard(left: Set<string>, right: Set<string>): number | null {
  if (!left.size && !right.size) {
    return null;
  }
  let common = 0;
  for (const item of left) {
    if (right.has(item)) {
      common++;
    }
  }
  return common / new Set([...left, ...right]).size;
}

function lexicalOverlap(left: string[], right: string[]): number | null {
  if (!left.length && !right.length) {
    return null;
  }
  return jaccard(new Set(left), new Set(right));
}

function numberSimilarity(left: Quantity[], right: Quantity[]): number | null {
  const count = Math.max(left.length, right.length);
  if (!count) {
    return null;
  }
  const used = new Set<number>();
  let same = 0;
  for (const number of left) {
    const index = right.findIndex((other, i) =>
      !used.has(i) && other.kind === number.kind && equivalent(other.normalized, number.normalized));
    if (index >= 0) {
      same++;
      used.add(index);
    }
  }
  return same / count;
}

function lengthSimilarity(left: number, right: number): number {
  const relative = (left + 1) / (right + 1);
  return 1 / (1 + Math.abs(Math.log(relative)));
}

function similarity(left: WindowFeatures, right: WindowFeatures): number {
  const parts: [number | null, number][] = [
    [jaccard(left.concepts, right.concepts), 0.5],
    [numberSimilarity(left.quantities, right.quantities), 0.2],
    [lexicalOverlap(left.tokenKeys, right.tokenKeys), 0.2],
    [lengthSimilarity(left.length, right.length), 0.1],
  ];
  let weight = 0;
  let value = 0;
  for (const [score, factor] of parts) {
    if (score !== null) {
      weight += factor;
      value += factor * score;
    }
  }
  if (weight === 0) {
    return 0;
  }
  const result = value / weight;
  if (!left.concepts.size && !right.concepts.size
      && !left.quantities.length && !right.quantities.length) {
    // 长度或字面相近本身只是弱证据。
    return 0.42 * result;
  }
  return result;
}

function adjacentWindows(analysis: SegmentAnalysis): number[][] {
  const windows: number[][] = [];
  for (let i = 0; i < analysis.sentences.length; i++) {
    windows.push([i]);
    if (i + 1 < analysis.sentences.length) {
      windows.push([i, i + 1]);
    }
  }
  return windows;
}

function buildCandidateId(source: Omit<FragmentSource, 'candidateId'>): string {
  return digest(source).slice(0, 24);
}

export function parseSearchRequest(value: unknown): SearchRequest {
  const raw = value as Record<string, unknown>;
  if (!raw || typeof raw !== 'object') {
    fail('INVALID_INPUT', '检索请求必须是对象');
  }
  const sourceLanguage = asLanguage(raw.sourceLanguage, '原文语言');
  const targetLanguage = asLanguage(raw.targetLanguage, '译文语言');
  if (sourceLanguage === targetLanguage) {
    fail('INVALID_INPUT', '原文与译文语言必须不同');
  }
  return {
    productId: asId(raw.productId, '当前商品编号'),
    sourceLanguage,
    targetLanguage,
    sourceText: asText(raw.sourceText, '待翻译段落'),
  };
}

export class Memory {
  private readonly fragments: CorpusFragment[] = [];
  private readonly state: State;

  constructor(
    private readonly analyzer: Analyzer,
    state: State,
    private readonly clock: () => string = () => new Date().toISOString(),
  ) {
    this.state = state;
    for (const doc of state.documents) {
      const revisions = [...doc.history, doc.revision];
      for (const publication of doc.publications) {
        const revision = revisions.find(item => item.version === publication.version);
        if (!revision) {
          fail('CORRUPT_STATE', `发布版本 ${publication.version} 缺少对应历史文案`);
        }
        const { caption, report } = revision;
        for (const pair of report.alignment.pairs) {
          if (!pair.source.length || !pair.target.length) {
            continue;
          }
          const sourceWindow = windowFromAnalysis(report.source, pair.source);
          const targetWindow = windowFromAnalysis(report.target, pair.target);
          const base: Omit<FragmentSource, 'candidateId'> = {
            documentId: doc.id,
            productId: caption.productId,
            sourceLanguage: caption.sourceLanguage,
            targetLanguage: caption.targetLanguage,
            version: publication.version,
            glossaryVersion: report.glossaryVersion,
            reportFingerprint: publication.reportFingerprint,
            publishedAt: publication.publishedAt,
            reviewer: publication.reviewer,
            sourceSentences: pair.source,
            targetSentences: pair.target,
            sourceText: sourceWindow.text,
            targetText: targetWindow.text,
          };
          const source: FragmentSource = { ...base, candidateId: buildCandidateId(base) };
          const historicalConcepts = new Set<string>([
            ...sourceWindow.concepts,
            ...targetWindow.concepts,
          ]);
          this.fragments.push({
            source,
            historicalSource: sourceWindow,
            historicalTarget: targetWindow,
            historicalConcepts,
          });
        }
      }
    }
  }

  get glossary(): Glossary {
    return this.analyzer.glossary;
  }

  private find(candidateId: string): CorpusFragment {
    const fragment = this.fragments.find(item => item.source.candidateId === candidateId);
    if (!fragment) {
      fail('UNKNOWN_CANDIDATE', '历史候选不存在或来自未发布文案: ' + candidateId);
    }
    return fragment;
  }

  private sourceDocument(documentId: string): CaptionDocument | undefined {
    return this.state.documents.find(item => item.id === documentId);
  }

  search(request: SearchRequest): FragmentCandidate[] {
    const product = this.analyzer.product(request.productId);
    const requestAnalysis = this.analyzer.scanText(request.sourceText, request.sourceLanguage);
    const windows = adjacentWindows(requestAnalysis).map(indices =>
      windowFromAnalysis(requestAnalysis, indices));
    const scored: { fragment: CorpusFragment; score: number; requestWindow: WindowFeatures }[] = [];
    for (const fragment of this.fragments) {
      const fragmentSource = fragment.source;
      if (fragmentSource.sourceLanguage !== request.sourceLanguage
          || fragmentSource.targetLanguage !== request.targetLanguage) {
        continue;
      }
      let best = 0;
      let bestWindow = windows[0];
      for (const window of windows) {
        const score = similarity(window, fragment.historicalSource);
        if (score > best) {
          best = score;
          bestWindow = window;
        }
      }
      if (best >= MIN_SCORE) {
        scored.push({ fragment, score: best, requestWindow: bestWindow });
      }
    }
    const verdictRank: Record<ApplicabilityVerdict, number> = {
      reusable: 0,
      uncertain: 1,
      rewrite: 2,
    };
    return scored
      .map(item => ({
        candidateId: item.fragment.source.candidateId,
        score: Number(item.score.toFixed(4)),
        source: item.fragment.source,
        applicability: this.verify(item.fragment, product, item.requestWindow),
      }))
      .map(candidate => ({
        ...candidate,
        sharedConcepts: candidate.applicability.sharedConcepts,
        residualConcepts: candidate.applicability.residualConcepts,
        note: REUSE_NOTE,
      }))
      .sort((a, b) =>
        b.score - a.score
        || verdictRank[a.applicability.verdict] - verdictRank[b.applicability.verdict]
        || b.source.publishedAt.localeCompare(a.source.publishedAt)
        || a.candidateId.localeCompare(b.candidateId))
      .slice(0, MAX_CANDIDATES);
  }

  private verify(
    fragment: CorpusFragment,
    product: CatalogEntry,
    requestWindow: WindowFeatures,
  ): Applicability {
    const conflicts: FragmentConflict[] = [];
    const source = fragment.source;
    const recheckedAt = new Date(this.clock()).toISOString();
    const currentSource = this.analyzer.scanText(source.sourceText, source.sourceLanguage);
    const currentTarget = this.analyzer.scanText(source.targetText, source.targetLanguage);
    const currentSourceWindow = windowFromAnalysis(currentSource,
      fragment.source.sourceSentences.map((_, i) => i));
    const currentTargetWindow = windowFromAnalysis(currentTarget,
      fragment.source.targetSentences.map((_, i) => i));
    const currentConcepts = new Set<string>([
      ...currentSourceWindow.concepts,
      ...currentTargetWindow.concepts,
    ]);

    if (source.glossaryVersion !== this.analyzer.glossary.version) {
      conflicts.push({
        code: 'glossary-drift',
        severity: 'warning',
        message: `片段依据词表 ${source.glossaryVersion} 发布，当前词表为 ${this.analyzer.glossary.version}，语义已按新词表重新核验`,
        related: [source.glossaryVersion, this.analyzer.glossary.version],
      });
    }

    // 1. 新词表下出现无法自行决定的多义表达。
    for (const ambiguity of [...currentSourceWindow.ambiguities, ...currentTargetWindow.ambiguities]) {
      conflicts.push({
        code: 'term-ambiguity',
        severity: 'blocking',
        message: `当前词表下表达“${ambiguity.text}”对应多个术语，无法确定历史含义`,
        related: ambiguity.concepts,
      });
    }

    // 2. 旧词形在新词表下的概念映射发生确定性变化。
    const driftedIn: string[] = [];
    const driftedOut: string[] = [];
    for (const concept of fragment.historicalConcepts) {
      if (!currentConcepts.has(concept)) {
        driftedOut.push(concept);
      }
    }
    for (const concept of currentConcepts) {
      if (!fragment.historicalConcepts.has(concept)) {
        driftedIn.push(concept);
      }
    }
    if (driftedIn.length || driftedOut.length) {
      conflicts.push({
        code: 'term-meaning-drift',
        severity: 'blocking',
        message: '同一词形在当前词表下映射的术语已变化，历史译句不能按旧含义沿用',
        related: flatUnique([...driftedOut, ...driftedIn]).sort(),
      });
    }

    // 3. 当前商品不允许片段携带的概念（材料或包装角色不同的主要拦截点）。
    for (const concept of currentConcepts) {
      if (!product.allowedConcepts.includes(concept)) {
        conflicts.push({
          code: 'disallowed-concept',
          severity: 'blocking',
          message: `片段包含当前商品不允许的术语 ${concept}，即使词形与数字相近也不能直接沿用`,
          related: [concept],
        });
      }
    }

    // 4. 片段内部源/译数量在当前解析规则下是否仍然一致。
    const confirmedQuantities: Applicability['confirmedQuantities'] = [];
    const changedQuantities: Applicability['changedQuantities'] = [];
    const usedTarget = new Set<number>();
    const missing: Quantity[] = [];
    for (const number of currentSourceWindow.quantities) {
      const index = currentTargetWindow.quantities.findIndex((other, i) =>
        !usedTarget.has(i) && other.kind === number.kind
        && equivalent(other.normalized, number.normalized));
      if (index >= 0) {
        usedTarget.add(index);
        confirmedQuantities.push({ kind: number.kind, normalized: number.normalized });
      } else {
        missing.push(number);
      }
    }
    for (const number of missing) {
      const candidate = currentTargetWindow.quantities
        .filter((_, i) => !usedTarget.has(i))
        .find(other => other.kind === number.kind);
      if (candidate) {
        changedQuantities.push({
          kind: number.kind,
          historical: number.normalized,
          current: candidate.normalized,
        });
        conflicts.push({
          code: 'quantity-changed',
          severity: 'blocking',
          message: `数量 ${number.text} 的历史对应在当前解析下规范值不一致`,
          related: [number.kind],
        });
      } else {
        conflicts.push({
          code: 'quantity-missing',
          severity: 'blocking',
          message: `译文侧缺少数量表达 ${number.text}`,
          related: [number.kind],
        });
      }
    }
    for (const [i, number] of currentTargetWindow.quantities.entries()) {
      if (!usedTarget.has(i)) {
        conflicts.push({
          code: 'quantity-unexpected',
          severity: 'blocking',
          message: `译文侧数量表达 ${number.text} 没有原文对应`,
          related: [number.kind],
        });
      }
    }

    // 5. 数量角色：同类别数值与当前商品约束或待翻译段落不一致。
    const expectedByKind = new Map(product.quantities.map(q => [q.kind, q]));
    for (const number of currentSourceWindow.quantities) {
      const expected = expectedByKind.get(number.kind);
      if (expected && !equivalent(number.normalized, expected.value)) {
        conflicts.push({
          code: 'quantity-role-mismatch',
          severity: 'blocking',
          message: `片段的 ${number.kind} 数量 ${number.normalized} 与当前商品约束 ${expected.slot}=${expected.value} 不一致`,
          related: [expected.slot],
        });
      }
      const requestMatch = requestWindow.quantities.find(q => q.kind === number.kind);
      if (requestMatch && !equivalent(requestMatch.normalized, number.normalized)) {
        conflicts.push({
          code: 'quantity-role-mismatch',
          severity: 'blocking',
          message: `片段与待翻译段落的 ${number.kind} 数量角色取值不同（${number.normalized} vs ${requestMatch.normalized}）`,
          related: [number.kind],
        });
      }
    }

    // 6. 共同术语与剩余不明确内容。
    const sharedConcepts = [...requestWindow.concepts]
      .filter(concept => currentConcepts.has(concept))
      .sort();
    const residualConcepts = [...requestWindow.concepts]
      .filter(concept => !currentConcepts.has(concept))
      .sort();
    if (residualConcepts.length) {
      conflicts.push({
        code: 'uncovered-concept',
        severity: 'warning',
        message: '待翻译段落仍有术语未被历史片段覆盖，需要人工补译: ' + residualConcepts.join(', '),
        related: residualConcepts,
      });
    }
    const requestKeys = new Set(requestWindow.tokenKeys);
    const fragmentKeys = new Set(currentSourceWindow.tokenKeys);
    let covered = 0;
    for (const key of requestKeys) {
      if (fragmentKeys.has(key)) {
        covered++;
      }
    }
    const residualRatio = requestKeys.size ? 1 - covered / requestKeys.size : 0;
    if (!sharedConcepts.length && !confirmedQuantities.length) {
      conflicts.push({
        code: 'insufficient-evidence',
        severity: 'blocking',
        message: '片段与待翻译段落没有共同术语或数量锚点，无法确认语义对应',
        related: [],
      });
    } else if (residualRatio >= 0.6 && !conflicts.some(c => c.severity === 'blocking')) {
      conflicts.push({
        code: 'insufficient-evidence',
        severity: 'warning',
        message: '过半文字无法由历史片段解释，剩余内容语义不明确',
        related: [],
      });
    }

    const verdict: ApplicabilityVerdict = conflicts.some(c => c.code === 'term-ambiguity')
      ? 'uncertain'
      : conflicts.some(c => c.severity === 'blocking')
        ? 'rewrite'
        : conflicts.some(c => c.code === 'insufficient-evidence')
          ? 'uncertain'
          : 'reusable';

    return {
      verdict,
      conflicts,
      sharedConcepts,
      residualConcepts,
      confirmedQuantities,
      changedQuantities,
      currentGlossaryVersion: this.analyzer.glossary.version,
      recheckedAt,
    };
  }

  verifyCandidate(candidateId: string, request: SearchRequest): Applicability {
    const product = this.analyzer.product(request.productId);
    const fragment = this.find(candidateId);
    const requestAnalysis = this.analyzer.scanText(request.sourceText, request.sourceLanguage);
    let bestWindow = windowFromAnalysis(requestAnalysis, [0]);
    let best = -1;
    for (const indices of adjacentWindows(requestAnalysis)) {
      const window = windowFromAnalysis(requestAnalysis, indices);
      const score = similarity(window, fragment.historicalSource);
      if (score > best) {
        best = score;
        bestWindow = window;
      }
    }
    return this.verify(fragment, product, bestWindow);
  }

  sourceOf(candidateId: string): FragmentSource {
    return this.find(candidateId).source;
  }

  checkCitation(citation: CitationRecord, doc: CaptionDocument): CitationCheck {
    const fragment = this.fragments.find(item =>
      item.source.candidateId === citation.candidateId);
    // 引用来源固定在最初选用的文档与版本上，需到来源文档（而非当前编辑文档）回查。
    const sourceDoc = this.sourceDocument(citation.source.documentId);
    const sourceResolvable = !!fragment && !!sourceDoc
      && sourceDoc.publications.some(p => p.version === citation.source.version)
      && [...sourceDoc.history, sourceDoc.revision].some(r => r.version === citation.source.version)
      && sourceDoc.publications.some(p =>
        p.version === citation.source.version
        && p.reportFingerprint === citation.source.reportFingerprint);
    const caption = doc.revision.caption;
    const sourceStill = caption.sourceText.slice(
      citation.sourceRange.start, citation.sourceRange.end) ===
      citation.source.sourceText && citation.sourceRange.end <= caption.sourceText.length;
    const targetStill = caption.targetText.slice(
      citation.targetRange.start, citation.targetRange.end) === citation.targetText
      && citation.targetRange.end <= caption.targetText.length;
    const stillApplied = sourceStill && targetStill;

    const latestSourcePublication = sourceDoc?.publications.at(-1);
    const supersededBy = latestSourcePublication
      && latestSourcePublication.version > citation.source.version
      ? { version: latestSourcePublication.version, publishedAt: latestSourcePublication.publishedAt }
      : null;

    const conflicts: FragmentConflict[] = [];
    let applicability: Applicability;
    if (fragment) {
      const product = this.analyzer.product(caption.productId);
      const requestAnalysis = this.analyzer.scanText(
        caption.sourceText.slice(citation.sourceRange.start, citation.sourceRange.end),
        caption.sourceLanguage);
      const requestWindow = windowFromAnalysis(requestAnalysis,
        requestAnalysis.sentences.map((_, i) => i));
      applicability = this.verify(fragment, product, requestWindow);
    } else {
      applicability = {
        verdict: 'uncertain',
        conflicts: [{
          code: 'insufficient-evidence',
          severity: 'blocking',
          message: '引用来源已无法在当前发布历史中回查，不能继续作为参考依据',
          related: [],
        }],
        sharedConcepts: [],
        residualConcepts: [],
        confirmedQuantities: [],
        changedQuantities: [],
        currentGlossaryVersion: this.analyzer.glossary.version,
        recheckedAt: new Date(this.clock()).toISOString(),
      };
    }
    if (!stillApplied) {
      conflicts.push({
        code: 'insufficient-evidence',
        severity: 'blocking',
        message: '相邻句编辑后引用范围的文字已经改变，原对应不能自动沿用',
        related: [],
      });
    }
    if (supersededBy) {
      conflicts.push({
        code: 'glossary-drift',
        severity: 'warning',
        message: `来源文档已发布新版本 ${supersededBy.version}，引用仍固定在版本 ${citation.source.version}`,
        related: [String(citation.source.version), String(supersededBy.version)],
      });
    }

    // 引用不绕过复核：当前文案的阻断问题只要与引用范围重叠就正常呈现。
    const report = this.analyzer.analyze(caption);
    const overlappingBlockingFindings = report.findings
      .filter(finding => finding.severity === 'blocking')
      .filter(finding =>
        finding.source.some(span =>
          span.start < citation.sourceRange.end && citation.sourceRange.start < span.end)
        || finding.target.some(span =>
          span.start < citation.targetRange.end && citation.targetRange.start < span.end))
      .map(finding => ({ id: finding.id, code: finding.code, message: finding.message }));

    return {
      citation,
      sourceResolvable,
      stillApplied,
      supersededBy,
      applicability,
      overlappingBlockingFindings,
      conflicts,
    };
  }
}

export interface Adoption {
  documentId: string;
  version: number;
  candidateId: string;
  sourceRange: { start: number; end: number };
  targetRange: { start: number; end: number };
  reviewer: string;
}

export function buildCitation(
  doc: CaptionDocument,
  fragmentSource: FragmentSource,
  adoption: Adoption,
  time: string,
): CitationRecord {
  const caption = doc.revision.caption;
  const { sourceRange, targetRange } = adoption;
  if (!Number.isSafeInteger(sourceRange.start) || !Number.isSafeInteger(sourceRange.end)
      || !Number.isSafeInteger(targetRange.start) || !Number.isSafeInteger(targetRange.end)
      || sourceRange.start < 0 || targetRange.start < 0
      || sourceRange.end > caption.sourceText.length
      || targetRange.end > caption.targetText.length
      || sourceRange.end <= sourceRange.start || targetRange.end <= targetRange.start) {
    fail('INVALID_SPAN', '选用范围超出当前文案或不是有效区间');
  }
  const targetText = caption.targetText.slice(targetRange.start, targetRange.end);
  if (!targetText.trim()) {
    fail('INVALID_SPAN', '选用的译文范围为空');
  }
  return {
    citationId: digest({
      documentId: doc.id,
      candidateId: fragmentSource.candidateId,
      sourceRange,
      targetRange,
      nonce: randomUUID(),
    }).slice(0, 24),
    documentId: doc.id,
    version: doc.revision.version,
    fingerprint: doc.revision.report.fingerprint,
    candidateId: fragmentSource.candidateId,
    source: fragmentSource,
    sourceRange: { ...sourceRange },
    targetRange: { ...targetRange },
    targetText,
    reviewer: adoption.reviewer,
    adoptedAt: time,
  };
}
