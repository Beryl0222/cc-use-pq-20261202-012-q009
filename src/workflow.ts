import {
  type Caption, type CaptionDocument, type DraftRevision,
  type Publication, type State, type Decision, type Finding,
  type CitationRecord,
  asId, asText, fail,
} from './model.js';
import { parseCaption } from './glossary.js';
import { Analyzer } from './analyzer.js';
import { Store } from './store.js';
import {
  Memory, buildCitation, parseSearchRequest,
  type Adoption, type CitationCheck, type FragmentCandidate, type SearchRequest,
} from './memory.js';

type Clock = () => string;

function getDocument(state: State, id: string): CaptionDocument {
  const found = state.documents.find(document => document.id === id);
  if (!found) {
    fail('UNKNOWN_DOCUMENT', '未找到文案 ' + id);
  }
  return found;
}

function checkVersion(doc: CaptionDocument, version: number): void {
  if (!Number.isSafeInteger(version) || version !== doc.revision.version) {
    fail('STALE_VERSION', '文案已经更新，请重新读取当前版本');
  }
}

function checkFingerprint(revision: DraftRevision, fingerprint: string): void {
  if (fingerprint !== revision.report.fingerprint) {
    fail('STALE_ANALYSIS', '复核所依据的分析报告已经变化');
  }
}

function findingById(revision: DraftRevision, id: string): Finding {
  const finding = revision.report.findings.find(item => item.id === id);
  if (!finding) {
    fail('UNKNOWN_FINDING', '报告中不存在该问题');
  }
  return finding;
}

function validateTimestamp(time: string): string {
  if (!Number.isFinite(Date.parse(time))) {
    fail('INVALID_TIME', '操作时间无效');
  }
  return new Date(time).toISOString();
}

export interface ReviewAction {
  version: number;
  fingerprint: string;
  reviewer: string;
  reason: string;
  findingId: string;
}

export interface PublishAction {
  version: number;
  fingerprint: string;
  reviewer: string;
}

export interface ReviewSummary {
  resolutionRequired: string[];
  accepted: string[];
  ready: boolean;
}

export function summarize(revision: DraftRevision): ReviewSummary {
  const accepted: string[] = [];
  const resolutionRequired: string[] = [];
  for (const finding of revision.report.findings) {
    const decision = revision.decisions.find(d => d.findingId === finding.id);
    if (finding.severity === 'blocking' || !decision || decision.disposition !== 'accepted') {
      resolutionRequired.push(finding.id);
    } else {
      accepted.push(finding.id);
    }
  }
  return {
    resolutionRequired,
    accepted,
    ready: resolutionRequired.length === 0,
  };
}

export class Workflow {
  constructor(
    private readonly store: Store,
    private readonly analyzer: Analyzer,
    private readonly clock: Clock = () => new Date().toISOString(),
  ) {}

  private now(): string {
    return validateTimestamp(this.clock());
  }

  private analyze(caption: Caption, version: number, time: string): DraftRevision {
    const report = this.analyzer.analyze(caption);
    return {
      version,
      caption,
      report,
      createdAt: time,
      decisions: [],
    };
  }

  create(id: string, input: unknown): CaptionDocument {
    const documentId = asId(id, '文案编号');
    const caption = parseCaption(input);
    const time = this.now();
    return this.store.transact(state => {
      if (state.documents.some(doc => doc.id === documentId)) {
        fail('DUPLICATE_DOCUMENT', '文案编号已存在');
      }
      const document: CaptionDocument = {
        id: documentId,
        revision: this.analyze(caption, 1, time),
        history: [],
        publications: [],
        status: 'editing',
        updatedAt: time,
      };
      state.documents.push(document);
      return {
        output: document,
        action: 'create',
        documentId,
        version: 1,
        time,
      };
    });
  }

  get(id: string): CaptionDocument {
    return getDocument(this.store.read(), id);
  }

  list(): CaptionDocument[] {
    return this.store.read().documents;
  }

  revise(id: string, version: number, caption: unknown): CaptionDocument {
    const parsed = parseCaption(caption);
    const time = this.now();
    return this.store.transact(state => {
      const doc = getDocument(state, id);
      checkVersion(doc, version);
      const previous = doc.revision;
      if (parsed.productId !== previous.caption.productId ||
          parsed.sourceLanguage !== previous.caption.sourceLanguage ||
          parsed.targetLanguage !== previous.caption.targetLanguage) {
        fail('IMMUTABLE_DOCUMENT_IDENTITY', '文案所属商品和语言对不能修改');
      }
      const next = this.analyze(parsed, version + 1, time);
      doc.history.push(previous);
      doc.revision = next;
      doc.status = 'editing';
      doc.updatedAt = time;
      return {
        output: doc,
        action: 'revise',
        documentId: id,
        version: next.version,
        time,
      };
    });
  }

  requestReview(id: string, version: number, fingerprint: string): CaptionDocument {
    const time = this.now();
    return this.store.transact(state => {
      const doc = getDocument(state, id);
      checkVersion(doc, version);
      checkFingerprint(doc.revision, fingerprint);
      if (doc.status !== 'editing') {
        fail('INVALID_TRANSITION', '只有编辑中的文案可以进入复核');
      }
      doc.status = 'review';
      doc.updatedAt = time;
      return {
        output: doc,
        action: 'request-review',
        documentId: id,
        version,
        time,
      };
    });
  }

  acceptWarning(id: string, action: ReviewAction): CaptionDocument {
    const reviewer = asText(action.reviewer, '复核人', 100);
    const reason = asText(action.reason, '复核依据', 1000);
    const time = this.now();
    return this.store.transact(state => {
      const doc = getDocument(state, id);
      checkVersion(doc, action.version);
      checkFingerprint(doc.revision, action.fingerprint);
      if (doc.status !== 'review') {
        fail('INVALID_TRANSITION', '当前文案未进入复核状态');
      }
      const finding = findingById(doc.revision, action.findingId);
      if (finding.severity === 'blocking') {
        fail('BLOCKING_FINDING', '阻断问题必须修正文案后重新分析');
      }
      if (doc.revision.decisions.some(item => item.findingId === finding.id)) {
        fail('DUPLICATE_DECISION', '此问题已经复核');
      }
      const decision: Decision = {
        findingId: finding.id,
        disposition: 'accepted',
        reviewer,
        reason,
        at: time,
      };
      doc.revision.decisions.push(decision);
      doc.updatedAt = time;
      return {
        output: doc,
        action: 'accept-warning',
        documentId: id,
        version: action.version,
        time,
      };
    });
  }

  publish(id: string, action: PublishAction): Publication {
    const reviewer = asText(action.reviewer, '发布复核人', 100);
    const time = this.now();
    return this.store.transact(state => {
      const doc = getDocument(state, id);
      checkVersion(doc, action.version);
      checkFingerprint(doc.revision, action.fingerprint);
      if (doc.status !== 'review') {
        fail('INVALID_TRANSITION', '只有复核中的文案可发布');
      }
      const current = this.analyzer.analyze(doc.revision.caption);
      if (current.fingerprint !== doc.revision.report.fingerprint) {
        fail('STALE_ANALYSIS', '术语或商品约束已变更，请建立并复核新版本');
      }
      const summary = summarize(doc.revision);
      if (!summary.ready) {
        fail('UNRESOLVED_FINDINGS', '仍有未解决或未接受的校对问题: ' +
          summary.resolutionRequired.join(', '));
      }
      const publication: Publication = {
        documentId: id,
        version: action.version,
        productId: doc.revision.caption.productId,
        language: doc.revision.caption.targetLanguage,
        text: doc.revision.caption.targetText,
        reportFingerprint: current.fingerprint,
        publishedAt: time,
        reviewer,
      };
      doc.publications.push(publication);
      doc.status = 'published';
      doc.updatedAt = time;
      return {
        output: publication,
        action: 'publish',
        documentId: id,
        version: action.version,
        time,
      };
    });
  }

  published(id: string, version?: number): Publication {
    const doc = this.get(id);
    const result = version === undefined
      ? doc.publications.at(-1)
      : doc.publications.find(p => p.version === version);
    if (!result) {
      fail('NOT_PUBLISHED', '所请求的文案版本尚未发布');
    }
    return result;
  }

  compare(id: string, earlier: number, later: number): {
    before: DraftRevision; after: DraftRevision; added: Finding[]; removed: Finding[];
  } {
    const doc = this.get(id);
    const revisions = [...doc.history, doc.revision];
    const before = revisions.find(r => r.version === earlier);
    const after = revisions.find(r => r.version === later);
    if (!before || !after || before.version >= after.version) {
      fail('INVALID_VERSION_RANGE', '需要两个先后存在的文案版本');
    }
    const left = new Set(before.report.findings.map(f => f.id));
    const right = new Set(after.report.findings.map(f => f.id));
    return {
      before,
      after,
      added: after.report.findings.filter(f => !left.has(f.id)),
      removed: before.report.findings.filter(f => !right.has(f.id)),
    };
  }

  private memory(): Memory {
    return new Memory(this.analyzer, this.store.read(), this.clock);
  }

  searchMemory(input: unknown): FragmentCandidate[] {
    const request: SearchRequest = parseSearchRequest(input);
    return this.memory().search(request);
  }

  verifyCandidate(candidateId: string, input: unknown) {
    const request = parseSearchRequest(input);
    return {
      candidateId: asId(candidateId, '候选编号'),
      applicability: this.memory().verifyCandidate(asId(candidateId, '候选编号'), request),
    };
  }

  adoptCitation(id: string, action: {
    version: number;
    fingerprint: string;
    candidateId: string;
    sourceRange: { start: number; end: number };
    targetRange: { start: number; end: number };
    reviewer: string;
  }): CitationRecord {
    const candidateId = asId(action.candidateId, '候选编号');
    const reviewer = asText(action.reviewer, '采纳人', 100);
    const time = this.now();
    return this.store.transact(state => {
      const doc = getDocument(state, id);
      checkVersion(doc, action.version);
      checkFingerprint(doc.revision, action.fingerprint);
      if (doc.status !== 'editing') {
        fail('INVALID_TRANSITION', '只有编辑中的文案可以采纳历史片段引用');
      }
      const source = new Memory(this.analyzer, state, this.clock).sourceOf(candidateId);
      const adoption: Adoption = {
        documentId: id,
        version: action.version,
        candidateId,
        sourceRange: action.sourceRange,
        targetRange: action.targetRange,
        reviewer,
      };
      const citation = buildCitation(doc, source, adoption, time);
      state.citations.push(citation);
      return {
        output: citation,
        action: 'adopt-citation',
        documentId: id,
        version: action.version,
        time,
      };
    });
  }

  citations(id: string): CitationRecord[] {
    getDocument(this.store.read(), id);
    return this.store.read().citations
      .filter(citation => citation.documentId === id)
      .map(citation => structuredClone(citation));
  }

  checkCitation(citationId: string): CitationCheck {
    const id = asId(citationId, '引用编号');
    const state = this.store.read();
    const citation = state.citations.find(item => item.citationId === id);
    if (!citation) {
      fail('UNKNOWN_CITATION', '未找到历史片段引用: ' + id);
    }
    const doc = state.documents.find(item => item.id === citation.documentId);
    if (!doc) {
      fail('UNKNOWN_DOCUMENT', '引用所对应的文案已不存在');
    }
    return new Memory(this.analyzer, state, this.clock).checkCitation(
      structuredClone(citation), structuredClone(doc));
  }
}
