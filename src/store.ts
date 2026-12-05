import {
  closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync,
  statSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { dirname, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import {
  type AuditEntry, type CaptionDocument, type State, type DraftRevision,
  type CitationRecord, type FragmentSource,
  fail,
} from './model.js';
import { digest } from './signature.js';

interface Journal {
  state: State;
  events: AuditEntry[];
}

interface Envelope {
  payload: Journal;
  checksum: string;
}

interface LockOwner {
  pid: number;
  token: string;
  createdAt: string;
}

export interface Mutation<T> {
  output: T;
  action: string;
  documentId: string;
  version: number;
  time: string;
}

function empty(): Journal {
  return {
    state: { schemaVersion: 1, sequence: 0, documents: [], citations: [] },
    events: [],
  };
}

function isLanguageValue(value: unknown): boolean {
  return value === 'zh' || value === 'en' || value === 'es';
}

function isSpanValue(value: unknown): boolean {
  return !!value && typeof value === 'object'
    && isInteger((value as { start: unknown }).start)
    && isInteger((value as { end: unknown }).end)
    && (value as { start: number }).start >= 0
    && (value as { end: number }).end > (value as { start: number }).start;
}

function assertFragmentSource(value: unknown): FragmentSource {
  const source = value as FragmentSource;
  if (!source || typeof source !== 'object'
      || typeof source.candidateId !== 'string' || !source.candidateId
      || typeof source.documentId !== 'string' || !source.documentId
      || typeof source.productId !== 'string' || !source.productId
      || !isLanguageValue(source.sourceLanguage) || !isLanguageValue(source.targetLanguage)
      || source.sourceLanguage === source.targetLanguage
      || !isInteger(source.version) || source.version <= 0
      || typeof source.glossaryVersion !== 'string' || !source.glossaryVersion
      || typeof source.reportFingerprint !== 'string' || !source.reportFingerprint
      || typeof source.publishedAt !== 'string' || !Date.parse(source.publishedAt)
      || typeof source.reviewer !== 'string' || !source.reviewer
      || !Array.isArray(source.sourceSentences) || !source.sourceSentences.length
      || !Array.isArray(source.targetSentences) || !source.targetSentences.length
      || source.sourceSentences.some(i => !isInteger(i) || i < 0)
      || source.targetSentences.some(i => !isInteger(i) || i < 0)
      || typeof source.sourceText !== 'string' || !source.sourceText.trim()
      || typeof source.targetText !== 'string' || !source.targetText.trim()) {
    fail('CORRUPT_STATE', '历史片段引用来源结构无效');
  }
  return source;
}

function assertCitation(value: unknown): CitationRecord {
  const citation = value as CitationRecord;
  if (!citation || typeof citation !== 'object'
      || typeof citation.citationId !== 'string' || !citation.citationId
      || typeof citation.documentId !== 'string' || !citation.documentId
      || !isInteger(citation.version) || citation.version <= 0
      || typeof citation.fingerprint !== 'string' || !citation.fingerprint
      || typeof citation.candidateId !== 'string' || !citation.candidateId
      || !isSpanValue(citation.sourceRange) || !isSpanValue(citation.targetRange)
      || typeof citation.targetText !== 'string' || !citation.targetText
      || typeof citation.reviewer !== 'string' || !citation.reviewer
      || !Date.parse(citation.adoptedAt)) {
    fail('CORRUPT_STATE', '历史片段引用记录结构无效');
  }
  assertFragmentSource(citation.source);
  if (citation.source.candidateId !== citation.candidateId) {
    fail('CORRUPT_STATE', '引用记录与来源候选不一致');
  }
  return citation;
}

function errno(error: unknown): string {
  return (error as NodeJS.ErrnoException).code || '';
}

function readJson(path: string): unknown {
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch (error) {
    if (errno(error)) {
      throw error;
    }
    fail('CORRUPT_STATE', '持久化文件不是有效 JSON: ' + path);
  }
}

function isInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function assertRevision(revision: DraftRevision): void {
  if (!revision || !isInteger(revision.version) || revision.version === 0 ||
    !revision.caption || !revision.report || !Array.isArray(revision.decisions) ||
    typeof revision.report.fingerprint !== 'string' || !Array.isArray(revision.report.findings)) {
    fail('CORRUPT_STATE', '保存的文案版本结构无效');
  }
  const findings = new Set(revision.report.findings.map(finding => finding.id));
  const decisions = new Set<string>();
  for (const decision of revision.decisions) {
    if (!findings.has(decision.findingId) || decisions.has(decision.findingId)) {
      fail('CORRUPT_STATE', '复核记录未对应唯一问题');
    }
    decisions.add(decision.findingId);
  }
}

function assertDocument(doc: CaptionDocument): void {
  if (!doc || typeof doc.id !== 'string' || !Array.isArray(doc.history) ||
      !Array.isArray(doc.publications) || !['editing', 'review', 'published'].includes(doc.status)) {
    fail('CORRUPT_STATE', '文案记录结构无效');
  }
  const versions = [...doc.history, doc.revision];
  for (const [i, version] of versions.entries()) {
    assertRevision(version);
    if (version.version !== i + 1) {
      fail('CORRUPT_STATE', '保存的文案版本不连续');
    }
  }
  let previous = 0;
  for (const published of doc.publications) {
    const version = versions[published.version - 1];
    if (!version || published.version <= previous || published.documentId !== doc.id ||
        published.reportFingerprint !== version.report.fingerprint ||
        published.text !== version.caption.targetText ||
        published.language !== version.caption.targetLanguage ||
        published.productId !== version.caption.productId) {
      fail('CORRUPT_STATE', '已发布记录与历史文案版本不一致');
    }
    previous = published.version;
  }
  if (doc.status === 'published' && previous !== doc.revision.version) {
    fail('CORRUPT_STATE', '当前已发布状态缺少对应发布记录');
  }
}

function validate(journal: Journal): void {
  if (!journal || !journal.state || journal.state.schemaVersion !== 1 ||
      !Array.isArray(journal.state.documents) || !Array.isArray(journal.events) ||
      !isInteger(journal.state.sequence) || journal.state.sequence !== journal.events.length) {
    fail('CORRUPT_STATE', '持久化版本、序号或记录清单无效');
  }
  if (!Array.isArray(journal.state.citations)) {
    // 兼容引入历史片段前写入的状态文件。
    journal.state.citations = [];
  }
  const ids = new Set<string>();
  const documentIndex = new Map(journal.state.documents.map(doc => [doc.id, doc]));
  for (const doc of journal.state.documents) {
    assertDocument(doc);
    if (ids.has(doc.id)) {
      fail('CORRUPT_STATE', '出现重复文案编号');
    }
    ids.add(doc.id);
  }
  const citationIds = new Set<string>();
  for (const raw of journal.state.citations) {
    const citation = assertCitation(raw);
    if (citationIds.has(citation.citationId)) {
      fail('CORRUPT_STATE', '历史片段引用编号重复');
    }
    citationIds.add(citation.citationId);
    const doc = documentIndex.get(citation.documentId);
    if (!doc) {
      fail('CORRUPT_STATE', '引用记录指向不存在的文案');
    }
    const revision = [...doc.history, doc.revision].find(item => item.version === citation.version);
    if (!revision || revision.report.fingerprint !== citation.fingerprint) {
      fail('CORRUPT_STATE', '引用记录所依据的文案版本或报告指纹无法回查');
    }
    if (citation.sourceRange.end > revision.caption.sourceText.length ||
        citation.targetRange.end > revision.caption.targetText.length ||
        revision.caption.targetText.slice(citation.targetRange.start, citation.targetRange.end)
          !== citation.targetText) {
      fail('CORRUPT_STATE', '引用记录的选用范围与当前文案不一致');
    }
  }
  for (let i = 0; i < journal.events.length; i++) {
    const event = journal.events[i];
    if (event.sequence !== i + 1 || !ids.has(event.documentId) || !isInteger(event.version)) {
      fail('CORRUPT_STATE', '审计流水不连续或引用未知文案');
    }
  }
}

function alive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (errno(error) === 'ESRCH') {
      return false;
    }
    return true;
  }
}

export class Store {
  readonly path: string;
  private readonly lockPath: string;

  constructor(path: string) {
    this.path = resolve(path);
    this.lockPath = this.path + '.lock';
    mkdirSync(dirname(this.path), { recursive: true });
  }

  private readJournal(): Journal {
    if (!existsSync(this.path)) {
      return empty();
    }
    const value = readJson(this.path) as Envelope;
    if (!value || typeof value.checksum !== 'string' || !value.payload ||
        digest(value.payload) !== value.checksum) {
      fail('CORRUPT_STATE', '状态摘要校验失败，避免继续覆盖');
    }
    validate(value.payload);
    return value.payload;
  }

  private persist(payload: Journal): void {
    validate(payload);
    const envelope: Envelope = {
      payload,
      checksum: digest(payload),
    };
    const temp = this.path + '.' + randomUUID() + '.tmp';
    let fd: number | undefined;
    try {
      fd = openSync(temp, 'wx', 0o600);
      writeFileSync(fd, JSON.stringify(envelope), 'utf8');
      fsyncSync(fd);
      closeSync(fd);
      fd = undefined;
      renameSync(temp, this.path);
      const parent = openSync(dirname(this.path), 'r');
      try {
        fsyncSync(parent);
      } finally {
        closeSync(parent);
      }
    } finally {
      if (fd !== undefined) {
        closeSync(fd);
      }
      if (existsSync(temp)) {
        unlinkSync(temp);
      }
    }
  }

  private lock(): LockOwner {
    const owner: LockOwner = {
      pid: process.pid,
      token: randomUUID(),
      createdAt: new Date().toISOString(),
    };
    let fd: number;
    try {
      fd = openSync(this.lockPath, 'wx', 0o600);
    } catch (error) {
      if (errno(error) === 'EEXIST') {
        fail('STATE_BUSY', '另一个文案操作正在占用状态文件');
      }
      throw error;
    }
    try {
      writeFileSync(fd, JSON.stringify(owner));
      fsyncSync(fd);
    } catch (error) {
      unlinkSync(this.lockPath);
      throw error;
    } finally {
      closeSync(fd);
    }
    return owner;
  }

  private unlock(owner: LockOwner): void {
    const current = readJson(this.lockPath) as LockOwner;
    if (current.token !== owner.token) {
      fail('LOCK_CHANGED', '状态锁所有者已变化');
    }
    unlinkSync(this.lockPath);
  }

  recoverLock(): boolean {
    // Recovery is an explicit operator action. Normal writers never remove a lock.
    if (!existsSync(this.lockPath)) {
      return false;
    }
    const original = statSync(this.lockPath);
    const owner = readJson(this.lockPath) as LockOwner;
    if (!owner || typeof owner.token !== 'string' || !Number.isSafeInteger(owner.pid)) {
      fail('INVALID_LOCK', '状态锁内容不完整，需要核对原文件');
    }
    if (alive(owner.pid)) {
      fail('STATE_BUSY', '锁所有者进程仍存在');
    }
    const current = statSync(this.lockPath);
    if (current.ino !== original.ino || current.dev !== original.dev) {
      fail('LOCK_CHANGED', '状态锁已变化，请重新核对');
    }
    this.readJournal();
    unlinkSync(this.lockPath);
    return true;
  }

  read(): State {
    return structuredClone(this.readJournal().state);
  }

  audit(documentId?: string): AuditEntry[] {
    const events = this.readJournal().events;
    return structuredClone(documentId ? events.filter(e => e.documentId === documentId) : events);
  }

  transact<T>(operation: (state: State) => Mutation<T>): T {
    const owner = this.lock();
    try {
      const journal = this.readJournal();
      const result = operation(journal.state);
      journal.state.sequence++;
      journal.events.push({
        sequence: journal.state.sequence,
        action: result.action,
        documentId: result.documentId,
        version: result.version,
        time: result.time,
      });
      this.persist(journal);
      return structuredClone(result.output);
    } finally {
      this.unlock(owner);
    }
  }
}
