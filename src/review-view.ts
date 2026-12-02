import {
  type CaptionDocument, type AnalysisReport, type SegmentAnalysis,
  type Span, type Finding, type Quantity, type Publication,
  contains, compareSpans, fail,
} from './model.js';
import { excerpt } from './text.js';
import { summarize } from './workflow.js';

export interface Highlight extends Span {
  text: string;
  findingIds: string[];
  severity: Finding['severity'] | null;
}

export interface EvidenceView {
  sentenceIndex: number;
  sentence: string;
  start: number;
  end: number;
  highlights: Highlight[];
}

function splitHighlights(text: string, span: Span, findings: Finding[], side: 'source' | 'target'): Highlight[] {
  const points = new Set([span.start, span.end]);
  const ranges: { span: Span; id: string; severity: Finding['severity'] }[] = [];
  for (const finding of findings) {
    for (const evidence of finding[side]) {
      if (evidence.end <= span.start || evidence.start >= span.end) {
        continue;
      }
      const clipped = {
        start: Math.max(evidence.start, span.start),
        end: Math.min(evidence.end, span.end),
      };
      ranges.push({
        span: clipped,
        id: finding.id,
        severity: finding.severity,
      });
      points.add(clipped.start);
      points.add(clipped.end);
    }
  }
  const sorted = [...points].sort((a, b) => a - b);
  const result: Highlight[] = [];
  for (let i = 0; i + 1 < sorted.length; i++) {
    const piece = { start: sorted[i], end: sorted[i + 1] };
    const matching = ranges.filter(({ span }) => contains(span, piece));
    const severity = matching.some(item => item.severity === 'blocking')
      ? 'blocking'
      : matching.length > 0 ? 'warning' : null;
    result.push({
      ...piece,
      text: excerpt(text, piece),
      findingIds: [...new Set(matching.map(item => item.id))].sort(),
      severity,
    });
  }
  return result;
}

function evidenceRows(
  text: string, segments: SegmentAnalysis, indices: number[], findings: Finding[],
  side: 'source' | 'target',
): EvidenceView[] {
  return indices.map(index => {
    const sentence = segments.sentences[index];
    return {
      sentenceIndex: index,
      sentence: excerpt(text, sentence),
      start: sentence.start,
      end: sentence.end,
      highlights: splitHighlights(text, sentence, findings, side),
    };
  });
}

export interface ReviewPair {
  source: EvidenceView[];
  target: EvidenceView[];
  score: number;
  findingIds: string[];
}

function citedInGroup(spans: Span[], group: EvidenceView[]): boolean {
  return spans.some(span => group.some(row =>
    row.start < span.end && span.start < row.end));
}

function pairs(doc: CaptionDocument): ReviewPair[] {
  const { report, caption } = doc.revision;
  return report.alignment.pairs.map(pair => {
    const source = evidenceRows(caption.sourceText, report.source, pair.source, report.findings, 'source');
    const target = evidenceRows(caption.targetText, report.target, pair.target, report.findings, 'target');
    return {
      source,
      target,
      score: pair.similarity,
      findingIds: report.findings
        .filter(finding => citedInGroup(finding.source, source) || citedInGroup(finding.target, target))
        .map(finding => finding.id),
    };
  });
}

function evidenceText(text: string, spans: Span[]): string[] {
  return [...spans].sort(compareSpans).map(span => excerpt(text, span));
}

function findingDetail(doc: CaptionDocument, finding: Finding) {
  const { caption, decisions } = doc.revision;
  return {
    ...finding,
    sourceQuotes: evidenceText(caption.sourceText, finding.source),
    targetQuotes: evidenceText(caption.targetText, finding.target),
    decision: decisions.find(item => item.findingId === finding.id) ?? null,
  };
}

function quantityRows(report: AnalysisReport): {
  source: Quantity[];
  target: Quantity[];
} {
  return {
    source: report.source.quantities,
    target: report.target.quantities,
  };
}

export function reviewView(doc: CaptionDocument) {
  return {
    documentId: doc.id,
    version: doc.revision.version,
    status: doc.status,
    fingerprint: doc.revision.report.fingerprint,
    glossaryVersion: doc.revision.report.glossaryVersion,
    pairs: pairs(doc),
    findings: doc.revision.report.findings.map(finding => findingDetail(doc, finding)),
    quantities: quantityRows(doc.revision.report),
    summary: summarize(doc.revision),
  };
}

export type ReviewFilter = {
  code?: string;
  unresolvedOnly?: boolean;
  severity?: Finding['severity'];
};

export function filterFindings(doc: CaptionDocument, filter: ReviewFilter) {
  const view = reviewView(doc);
  return view.findings.filter(finding =>
    (!filter.code || filter.code === finding.code)
    && (!filter.severity || filter.severity === finding.severity)
    && (!filter.unresolvedOnly || finding.decision === null));
}

export interface ProductSummary {
  productId: string;
  documents: number;
  drafts: number;
  inReview: number;
  published: number;
  blocking: number;
  unreviewedWarnings: number;
}

export function inventory(documents: CaptionDocument[]): ProductSummary[] {
  const result = new Map<string, ProductSummary>();
  for (const doc of documents) {
    const { productId } = doc.revision.caption;
    let total = result.get(productId);
    if (!total) {
      total = {
        productId,
        documents: 0,
        drafts: 0,
        inReview: 0,
        published: 0,
        blocking: 0,
        unreviewedWarnings: 0,
      };
      result.set(productId, total);
    }
    total.documents++;
    if (doc.status === 'editing') {
      total.drafts++;
    } else if (doc.status === 'review') {
      total.inReview++;
    } else {
      total.published++;
    }
    const unresolved = new Set(summarize(doc.revision).resolutionRequired);
    for (const finding of doc.revision.report.findings) {
      if (!unresolved.has(finding.id)) {
        continue;
      }
      if (finding.severity === 'blocking') {
        total.blocking++;
      } else {
        total.unreviewedWarnings++;
      }
    }
  }
  return [...result.values()].sort((a, b) => a.productId.localeCompare(b.productId));
}

export interface ExportRow {
  productId: string;
  language: string;
  documentId: string;
  version: number;
  text: string;
  publishedAt: string;
}

export function publicationIndex(documents: CaptionDocument[], productId?: string): ExportRow[] {
  const latest: Publication[] = documents.flatMap(doc => {
    const previous = doc.publications.at(-1);
    return previous && (!productId || previous.productId === productId) ? [previous] : [];
  });
  return latest.map(publication => ({
    productId: publication.productId,
    language: publication.language,
    documentId: publication.documentId,
    version: publication.version,
    text: publication.text,
    publishedAt: publication.publishedAt,
  })).sort((a, b) => a.productId.localeCompare(b.productId)
    || a.language.localeCompare(b.language) || a.documentId.localeCompare(b.documentId));
}

function csvCell(value: string | number): string {
  const text = String(value);
  return '"' + text.replace(/"/g, '""') + '"';
}

export function exportPublications(rows: ExportRow[]): string {
  const keys: (keyof ExportRow)[] = [
    'productId', 'language', 'documentId', 'version', 'text', 'publishedAt',
  ];
  const content = [keys.join(',')];
  for (const row of rows) {
    if (!row.documentId || !row.text) {
      fail('INVALID_PUBLICATION', '发布记录缺少文案或编号');
    }
    content.push(keys.map(key => csvCell(row[key])).join(','));
  }
  return content.join('\r\n') + '\r\n';
}
