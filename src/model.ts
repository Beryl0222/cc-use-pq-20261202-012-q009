export type Language = 'zh' | 'en' | 'es';

export const languages: readonly Language[] = ['zh', 'en', 'es'];

export interface Span {
  start: number;
  end: number;
}

export interface Token extends Span {
  surface: string;
  key: string;
  kind: 'word' | 'han' | 'number' | 'punctuation';
}

export interface Sentence extends Span {
  index: number;
  text: string;
  tokens: Token[];
}

export interface Phrase {
  text: string;
  language: Language;
}

export interface Concept {
  id: string;
  label: string;
  phrases: Phrase[];
  category: 'material' | 'product' | 'property' | 'packaging' | 'shipping';
  required: boolean;
  incompatible: string[];
}

export interface Glossary {
  version: string;
  concepts: Concept[];
}

export interface CatalogEntry {
  id: string;
  title: string;
  requiredConcepts: string[];
  allowedConcepts: string[];
  quantities: ExpectedQuantity[];
}

export type QuantityKind = 'count' | 'length' | 'mass' | 'duration';

export interface ExpectedQuantity {
  slot: string;
  kind: QuantityKind;
  value: number;
}

export interface Quantity extends Span {
  kind: QuantityKind;
  unit: string;
  value: number;
  normalized: number;
  text: string;
}

export interface Mention extends Span {
  concept: string;
  text: string;
  tokenStart: number;
  tokenEnd: number;
}

export interface TermAnalysis {
  matches: Mention[];
  ambiguities: TermAmbiguity[];
}

export interface TermAmbiguity extends Span {
  text: string;
  concepts: string[];
}

export interface SegmentAnalysis {
  sentences: Sentence[];
  mentions: Mention[];
  ambiguities: TermAmbiguity[];
  quantities: Quantity[];
}

export interface SegmentPair {
  source: number[];
  target: number[];
  similarity: number;
  cost: number;
}

export interface Alignment {
  pairs: SegmentPair[];
  score: number;
}

export type IssueCode =
  | 'missing-term'
  | 'unexpected-term'
  | 'ambiguous-term'
  | 'incompatible-term'
  | 'quantity-missing'
  | 'quantity-unexpected'
  | 'quantity-changed'
  | 'unaligned-source'
  | 'unaligned-target'
  | 'weak-alignment'
  | 'catalog-source-mismatch';

export interface Finding {
  id: string;
  code: IssueCode;
  severity: 'warning' | 'blocking';
  message: string;
  source: Span[];
  target: Span[];
  related: string[];
}

export interface Caption {
  productId: string;
  sourceLanguage: Language;
  sourceText: string;
  targetLanguage: Language;
  targetText: string;
}

export interface AnalysisReport {
  fingerprint: string;
  glossaryVersion: string;
  source: SegmentAnalysis;
  target: SegmentAnalysis;
  alignment: Alignment;
  findings: Finding[];
}

export interface Decision {
  findingId: string;
  disposition: 'accepted' | 'resolved';
  reviewer: string;
  reason: string;
  at: string;
}

export interface DraftRevision {
  version: number;
  caption: Caption;
  report: AnalysisReport;
  createdAt: string;
  decisions: Decision[];
}

export interface Publication {
  documentId: string;
  version: number;
  productId: string;
  language: Language;
  text: string;
  reportFingerprint: string;
  publishedAt: string;
  reviewer: string;
}

export interface FragmentSource {
  candidateId: string;
  documentId: string;
  productId: string;
  sourceLanguage: Language;
  targetLanguage: Language;
  version: number;
  glossaryVersion: string;
  reportFingerprint: string;
  publishedAt: string;
  reviewer: string;
  sourceSentences: number[];
  targetSentences: number[];
  sourceText: string;
  targetText: string;
}

export interface CitationRecord {
  citationId: string;
  documentId: string;
  version: number;
  fingerprint: string;
  candidateId: string;
  source: FragmentSource;
  sourceRange: Span;
  targetRange: Span;
  targetText: string;
  reviewer: string;
  adoptedAt: string;
}

export type DocumentStatus = 'editing' | 'review' | 'published';

export interface CaptionDocument {
  id: string;
  revision: DraftRevision;
  history: DraftRevision[];
  status: DocumentStatus;
  publications: Publication[];
  updatedAt: string;
}

export interface State {
  schemaVersion: 1;
  sequence: number;
  documents: CaptionDocument[];
  citations: CitationRecord[];
}

export interface AuditEntry {
  sequence: number;
  action: string;
  documentId: string;
  version: number;
  time: string;
}

export class DomainError extends Error {
  constructor(
    public readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'DomainError';
  }
}

export function fail(code: string, message: string): never {
  throw new DomainError(code, message);
}

export function isLanguage(value: unknown): value is Language {
  return languages.includes(value as Language);
}

export function asRecord(value: unknown, context: string): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    fail('INVALID_INPUT', context + ' 必须是对象');
  }
  return value as Record<string, unknown>;
}

export function asText(value: unknown, context: string, max = 20000): string {
  if (typeof value !== 'string') {
    fail('INVALID_INPUT', context + ' 必须是文本');
  }
  if (!value.trim() || value.length > max || value.includes('\u0000')) {
    fail('INVALID_INPUT', context + ' 为空、过长或含无效字符');
  }
  return value;
}

export function asId(value: unknown, context: string): string {
  const id = asText(value, context, 100);
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(id)) {
    fail('INVALID_INPUT', context + ' 包含不支持的字符');
  }
  return id;
}

export function asArray(value: unknown, context: string): unknown[] {
  if (!Array.isArray(value)) {
    fail('INVALID_INPUT', context + ' 必须是数组');
  }
  return value;
}

export function asBoolean(value: unknown, context: string): boolean {
  if (typeof value !== 'boolean') {
    fail('INVALID_INPUT', context + ' 必须是布尔值');
  }
  return value;
}

export function asPositive(value: unknown, context: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    fail('INVALID_INPUT', context + ' 必须是正有限数');
  }
  return value;
}

export function asLanguage(value: unknown, context: string): Language {
  if (!isLanguage(value)) {
    fail('INVALID_INPUT', context + ' 语言不受支持');
  }
  return value;
}

export function spanOf(value: Span): Span {
  return { start: value.start, end: value.end };
}

export function contains(outer: Span, inner: Span): boolean {
  return outer.start <= inner.start && inner.end <= outer.end;
}

export function overlaps(left: Span, right: Span): boolean {
  return left.start < right.end && right.start < left.end;
}

export function compareSpans(left: Span, right: Span): number {
  return left.start - right.start || left.end - right.end;
}

export function checkUnique<T>(items: T[], key: (item: T) => string, context: string): void {
  const seen = new Set<string>();
  for (const item of items) {
    const id = key(item);
    if (seen.has(id)) {
      fail('INVALID_INPUT', context + ' 重复: ' + id);
    }
    seen.add(id);
  }
}

export function flatUnique(values: string[]): string[] {
  return [...new Set(values)];
}
