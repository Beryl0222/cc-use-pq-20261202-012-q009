import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Analyzer } from '../src/analyzer.js';
import { parseCaption, parseGlossary, parseCatalog } from '../src/glossary.js';
import { Store } from '../src/store.js';
import { Workflow } from '../src/workflow.js';
import { Memory, parseSearchRequest } from '../src/memory.js';
import { digest } from '../src/signature.js';
import type { Caption } from '../src/model.js';

function sample(name: string): any {
  return JSON.parse(readFileSync('samples/' + name + '.json', 'utf8'));
}
const glossary = parseGlossary(sample('glossary'));
const catalogJson = sample('catalog');
const catalog = parseCatalog(catalogJson, glossary);
const analyzer = new Analyzer(glossary, catalog);
const good = parseCaption(sample('correct'));
const bad = parseCaption(sample('incorrect'));
const time = '2026-12-05T08:00:00.000Z';

function setup(t: TestContext, engine: Analyzer = analyzer) {
  const path = mkdtempSync(join(tmpdir(), 'market-lingo-memory-'));
  t.after(() => rmSync(path, { recursive: true, force: true }));
  const store = new Store(join(path, 'state.json'));
  const workflow = new Workflow(store, engine, () => time);
  return { store, workflow, path: store.path };
}

function publish(workflow: Workflow, id: string, caption: Caption) {
  const doc = workflow.create(id, caption);
  const { version, report } = doc.revision;
  workflow.requestReview(id, version, report.fingerprint);
  for (const finding of report.findings) {
    assert.equal(finding.severity, 'warning');
    workflow.acceptWarning(id, {
      version, fingerprint: report.fingerprint, findingId: finding.id,
      reason: '确认语义', reviewer: '测试复核人',
    });
  }
  return workflow.publish(id, { version, fingerprint: report.fingerprint, reviewer: '测试复核人' });
}

function memory(store: Store, engine: Analyzer = analyzer): Memory {
  return new Memory(engine, store.read(), () => time);
}

const request = (overrides: Partial<{ productId: string; sourceText: string }> = {}) => ({
  productId: 'sock-winter',
  sourceLanguage: 'zh' as const,
  targetLanguage: 'en' as const,
  sourceText: good.sourceText,
  ...overrides,
});

test('历史检索只收录已发布片段并保留确切原译文与来源', t => {
  const { workflow, store } = setup(t);
  publish(workflow, 'hist', good);
  workflow.create('draft', bad);
  const candidates = memory(store).search(request());
  assert.ok(candidates.length >= 1);
  assert.deepEqual(new Set(candidates.map(c => c.source.documentId)), new Set(['hist']));
  const first = candidates[0];
  assert.equal(first.source.version, 1);
  assert.equal(first.source.glossaryVersion, glossary.version);
  assert.equal(first.source.sourceLanguage, 'zh');
  assert.equal(first.source.targetLanguage, 'en');
  assert.ok(first.source.sourceText.includes('12双'));
  assert.ok(first.source.targetText.includes('24 pieces'));
  assert.ok(first.source.publishedAt);
  assert.ok(first.source.reviewer);
  assert.equal(first.candidateId.length, 24);
  assert.match(first.note, /仍须/);
});

test('同义表达、标点和句段拆合变化仍可召回并排在前列', t => {
  const { workflow, store } = setup(t);
  publish(workflow, 'hist', good);
  const variants = [
    '冬季纯棉袜子，十二双。长度20厘米。',
    '冬季棉袜子，12双！长度20厘米。',
    '冬季棉袜子，12双。长度20厘米',
  ];
  for (const text of variants) {
    const result = memory(store).search(request({ sourceText: text }));
    const sock = result.find(c => c.source.sourceText.includes('袜'));
    assert.ok(sock, text);
    assert.equal(sock.applicability.verdict, 'reusable');
    assert.deepEqual(sock.applicability.sharedConcepts.sort(), ['cotton', 'sock', 'winter'].sort());
    assert.ok(sock.score > 0.7);
    assert.deepEqual(sock.applicability.confirmedQuantities,
      [{ kind: 'count', normalized: 24 }]);
  }
  // 拆合：历史把两句合并为一句译文，单句请求仍能匹配到合并片段。
  const merged = { ...good, targetText: 'Winter cotton socks, 24 pieces, length 200 mm.' };
  publish(workflow, 'merged-doc', merged);
  const splitHits = memory(store).search(request({ sourceText: '棉袜子，12双。' }));
  assert.ok(splitHits.some(c => c.source.documentId === 'merged-doc'
    && c.source.targetText.includes('200 mm') && c.applicability.verdict === 'reusable'));
});

test('词形高度相似但材料不同的片段必须改写，不能沿用历史发布', t => {
  const { workflow, store } = setup(t);
  publish(workflow, 'cotton-doc', good);
  const woolCatalog = parseCatalog([
    ...catalogJson,
    {
      id: 'sock-wool', title: '羊毛袜', requiredConcepts: ['wool', 'sock'],
      allowedConcepts: ['wool', 'sock', 'winter', 'gift-box', 'fast-shipping'],
      quantities: [
        { slot: 'package', kind: 'count', value: 24 },
        { slot: 'length', kind: 'length', value: 200 },
      ],
    },
  ], glossary);
  const woolAnalyzer = new Analyzer(glossary, woolCatalog);
  const result = memory(store, woolAnalyzer).search({
    productId: 'sock-wool', sourceLanguage: 'zh', targetLanguage: 'en',
    sourceText: '冬季羊毛袜子，12双。长度20厘米。',
  });
  const cottonSock = result.find(c => c.source.sourceText.includes('棉'))!;
  assert.ok(cottonSock);
  assert.equal(cottonSock.applicability.verdict, 'rewrite');
  const blocking = cottonSock.applicability.conflicts.filter(c => c.severity === 'blocking');
  assert.ok(blocking.some(c => c.code === 'disallowed-concept' && c.related.includes('cotton')));
  assert.ok(cottonSock.applicability.residualConcepts.includes('wool'));
  // 仅长度相同的片段仍可作为参考，但不能证明整句正确。
  const lengthOnly = result.find(c => c.source.sourceText.includes('长度'))!;
  assert.equal(lengthOnly.applicability.verdict, 'reusable');
});

test('相同数字但数量角色不同（包装数与约束不符）判定为需改写', t => {
  const { workflow, store } = setup(t);
  publish(workflow, 'hist', good);
  const smallCatalog = parseCatalog([{
    id: 'sock-6pair', title: '六双棉袜', requiredConcepts: ['cotton', 'sock'],
    allowedConcepts: ['cotton', 'sock', 'winter', 'gift-box', 'fast-shipping'],
    quantities: [
      { slot: 'package', kind: 'count', value: 12 },
      { slot: 'length', kind: 'length', value: 200 },
    ],
  }], glossary);
  const smallAnalyzer = new Analyzer(glossary, smallCatalog);
  const result = memory(store, smallAnalyzer).search({
    productId: 'sock-6pair', sourceLanguage: 'zh', targetLanguage: 'en',
    sourceText: '冬季棉袜子，6双。长度20厘米。',
  });
  const sock = result.find(c => c.source.sourceText.includes('袜'))!;
  assert.equal(sock.applicability.verdict, 'rewrite');
  const roleConflicts = sock.applicability.conflicts
    .filter(c => c.code === 'quantity-role-mismatch' && c.severity === 'blocking');
  assert.ok(roleConflicts.length >= 1);
  assert.ok(roleConflicts.some(c => c.message.includes('package=12')));
});

test('旧词表形成的多义片段在新词表下只能标记为无法确定', t => {
  const { workflow, store } = setup(t);
  publish(workflow, 'hist', good);
  const drifted = sample('glossary');
  drifted.version = '2026-12-b';
  drifted.concepts.find((c: any) => c.id === 'recycled').phrases.push({ language: 'zh', text: '棉' });
  const driftAnalyzer = new Analyzer(parseGlossary(drifted), catalog);
  const result = memory(store, driftAnalyzer).search(request());
  const sock = result.find(c => c.source.sourceText.includes('袜'))!;
  assert.equal(sock.applicability.verdict, 'uncertain');
  const codes = sock.applicability.conflicts.map(c => c.code);
  assert.ok(codes.includes('glossary-drift'));
  assert.ok(codes.includes('term-ambiguity'));
  assert.equal(sock.applicability.currentGlossaryVersion, '2026-12-b');
});

test('旧词表下确定性词义漂移判定为需改写并指出概念变化', t => {
  const { workflow, store } = setup(t);
  publish(workflow, 'hist', good);
  const drifted = sample('glossary');
  drifted.version = '2026-12-c';
  const cotton = drifted.concepts.find((c: any) => c.id === 'cotton');
  cotton.phrases = cotton.phrases.filter((p: any) => !(p.language === 'zh' && p.text === '棉'));
  drifted.concepts.find((c: any) => c.id === 'recycled').phrases.push({ language: 'zh', text: '棉' });
  const driftAnalyzer = new Analyzer(parseGlossary(drifted), catalog);
  const result = memory(store, driftAnalyzer).search(request());
  const sock = result.find(c => c.source.sourceText.includes('袜'))!;
  assert.equal(sock.applicability.verdict, 'rewrite');
  const drift = sock.applicability.conflicts.find(c => c.code === 'term-meaning-drift')!;
  assert.ok(drift);
  assert.ok(drift.related.includes('recycled'));
});

test('检索按共同术语和数量语义排序，未发布新稿不进入候选', t => {
  const { workflow, store } = setup(t);
  publish(workflow, 'hist', good);
  const result = memory(store).search(request({ sourceText: '长度20厘米。' }));
  assert.ok(result[0].source.sourceText.includes('长度'));
  const allScores = result.map(c => c.score);
  assert.deepEqual(allScores, [...allScores].sort((a, b) => b - a));
  // 建立未发布新稿。
  workflow.create('unpublished', { ...good, sourceText: good.sourceText + '欢迎关注。',
    targetText: good.targetText + ' Welcome!' });
  const again = memory(store).search(request());
  assert.ok(!again.some(c => c.source.documentId === 'unpublished'));
});

test('语言方向不匹配的历史片段不会被召回', t => {
  const { workflow, store } = setup(t);
  publish(workflow, 'en-doc', good);
  const result = memory(store).search({
    ...request(),
    sourceLanguage: 'zh',
    targetLanguage: 'es',
  });
  assert.deepEqual(result, []);
});

test('采纳引用记录来源与选用范围，且不能用错误版本或指纹绕过', t => {
  const { workflow, store } = setup(t);
  publish(workflow, 'source-doc', good);
  const candidate = memory(store).search(request())
    .find(c => c.source.sourceText.includes('袜') && c.applicability.verdict === 'reusable')!;
  const editing = workflow.create('work-doc', {
    ...good, sourceText: candidate.source.sourceText, targetText: candidate.source.targetText,
  });
  const fp = editing.revision.report.fingerprint;
  const citation = workflow.adoptCitation('work-doc', {
    version: 1, fingerprint: fp, candidateId: candidate.candidateId,
    sourceRange: { start: 0, end: candidate.source.sourceText.length },
    targetRange: { start: 0, end: candidate.source.targetText.length },
    reviewer: '编辑甲',
  });
  assert.equal(citation.source.candidateId, candidate.candidateId);
  assert.equal(citation.source.documentId, 'source-doc');
  assert.equal(citation.targetText, candidate.source.targetText);
  assert.equal(citation.source.reportFingerprint, candidate.source.reportFingerprint);
  assert.throws(() => workflow.adoptCitation('work-doc', {
    version: 99, fingerprint: fp, candidateId: candidate.candidateId,
    sourceRange: { start: 0, end: 1 }, targetRange: { start: 0, end: 1 }, reviewer: '编辑甲',
  }), /已经更新/);
  assert.throws(() => workflow.adoptCitation('work-doc', {
    version: 1, fingerprint: 'wrong', candidateId: candidate.candidateId,
    sourceRange: { start: 0, end: 1 }, targetRange: { start: 0, end: 1 }, reviewer: '编辑甲',
  }), /报告指纹|分析报告/);
  assert.throws(() => workflow.adoptCitation('work-doc', {
    version: 1, fingerprint: fp, candidateId: 'missing-candidate',
    sourceRange: { start: 0, end: 1 }, targetRange: { start: 0, end: 1 }, reviewer: '编辑甲',
  }), /历史候选不存在/);
  assert.throws(() => workflow.adoptCitation('work-doc', {
    version: 1, fingerprint: fp, candidateId: candidate.candidateId,
    sourceRange: { start: 0, end: 999 }, targetRange: { start: 0, end: 1 }, reviewer: '编辑甲',
  }), /选用范围/);
  assert.equal(workflow.citations('work-doc').length, 1);
  assert.equal(store.audit().at(-1)?.action, 'adopt-citation');
});

test('采纳后仍须整篇复核，阻断问题作为正常问题呈现且不能发布', t => {
  const { workflow, store } = setup(t);
  publish(workflow, 'source-doc', good);
  const candidate = memory(store).search(request())
    .find(c => c.source.sourceText.includes('袜') && c.applicability.verdict === 'reusable')!;
  // 编辑稿沿用历史片段译文，但原文改成错误的 6 双，制造数量阻断问题。
  const editingCaption: Caption = {
    ...good,
    sourceText: '冬季棉袜子，6双。长度20厘米。',
    targetText: candidate.source.targetText,
  };
  const editing = workflow.create('work-doc', editingCaption);
  const fp = editing.revision.report.fingerprint;
  const citation = workflow.adoptCitation('work-doc', {
    version: 1, fingerprint: fp, candidateId: candidate.candidateId,
    sourceRange: { start: 0, end: editingCaption.sourceText.length },
    targetRange: { start: 0, end: candidate.source.targetText.length },
    reviewer: '编辑甲',
  });
  const check = workflow.checkCitation(citation.citationId);
  assert.ok(check.overlappingBlockingFindings.some(f => f.code === 'quantity-role-mismatch'
    || f.code === 'quantity-changed' || f.code === 'catalog-source-mismatch'));
  workflow.requestReview('work-doc', 1, fp);
  assert.throws(() => workflow.publish('work-doc', {
    version: 1, fingerprint: fp, reviewer: '复核人',
  }), /未解决/);
});

test('来源文档发布新版本后引用仍回查最初版本与范围，并提示已被取代', t => {
  const { workflow, store } = setup(t);
  publish(workflow, 'source-doc', good);
  const candidate = memory(store).search(request())
    .find(c => c.applicability.verdict === 'reusable')!;
  const editing = workflow.create('work-doc', {
    ...good, sourceText: candidate.source.sourceText, targetText: candidate.source.targetText,
  });
  const citation = workflow.adoptCitation('work-doc', {
    version: 1, fingerprint: editing.revision.report.fingerprint, candidateId: candidate.candidateId,
    sourceRange: { start: 0, end: candidate.source.sourceText.length },
    targetRange: { start: 0, end: candidate.source.targetText.length },
    reviewer: '编辑甲',
  });
  const next = { ...good, targetText: 'Winter cotton socks, 12 pairs. Length 20 cm.' };
  const rev2 = workflow.revise('source-doc', 1, next);
  workflow.requestReview('source-doc', 2, rev2.revision.report.fingerprint);
  for (const warning of rev2.revision.report.findings) {
    workflow.acceptWarning('source-doc', {
      version: 2, fingerprint: rev2.revision.report.fingerprint, findingId: warning.id,
      reason: '确认', reviewer: '复核人',
    });
  }
  workflow.publish('source-doc', {
    version: 2, fingerprint: rev2.revision.report.fingerprint, reviewer: '复核人',
  });
  const check = workflow.checkCitation(citation.citationId);
  assert.equal(check.sourceResolvable, true);
  assert.equal(check.stillApplied, true);
  assert.deepEqual(check.supersededBy, {
    version: 2, publishedAt: '2026-12-05T08:00:00.000Z',
  });
  assert.equal(check.citation.source.version, 1);
  assert.equal(check.citation.source.targetText, candidate.source.targetText);
  assert.ok(check.conflicts.some(c => c.code === 'glossary-drift' && c.severity === 'warning'));
  // 新发布不会让引用自动指向新版本。
  assert.equal(workflow.citations('work-doc')[0].source.version, 1);
});

test('相邻句编辑改变对应后引用被标记为不再适用', t => {
  const { workflow, store } = setup(t);
  publish(workflow, 'source-doc', good);
  const candidate = memory(store).search(request())
    .find(c => c.source.sourceText.includes('袜'))!;
  const base: Caption = {
    ...good, sourceText: candidate.source.sourceText, targetText: candidate.source.targetText,
  };
  const editing = workflow.create('work-doc', base);
  const citation = workflow.adoptCitation('work-doc', {
    version: 1, fingerprint: editing.revision.report.fingerprint, candidateId: candidate.candidateId,
    sourceRange: { start: 0, end: base.sourceText.length },
    targetRange: { start: 0, end: base.targetText.length },
    reviewer: '编辑甲',
  });
  // 修订替换了原文措辞，引用范围内的文字已不存在。
  workflow.revise('work-doc', 1, { ...base, sourceText: '冬季羊毛袜子，12双。' });
  const check = workflow.checkCitation(citation.citationId);
  assert.equal(check.stillApplied, false);
  assert.ok(check.conflicts.some(c => c.severity === 'blocking'
    && c.message.includes('相邻句')));
});

test('引用随状态持久化，重启后仍可回查，损坏引用被拒绝加载', t => {
  const { workflow, store, path } = setup(t);
  publish(workflow, 'source-doc', good);
  const candidate = memory(store).search(request())
    .find(c => c.applicability.verdict === 'reusable')!;
  const editing = workflow.create('work-doc', {
    ...good, sourceText: candidate.source.sourceText, targetText: candidate.source.targetText,
  });
  const citation = workflow.adoptCitation('work-doc', {
    version: 1, fingerprint: editing.revision.report.fingerprint, candidateId: candidate.candidateId,
    sourceRange: { start: 0, end: candidate.source.sourceText.length },
    targetRange: { start: 0, end: candidate.source.targetText.length },
    reviewer: '编辑甲',
  });
  const restored = new Workflow(new Store(path), analyzer, () => time);
  assert.equal(restored.citations('work-doc')[0].citationId, citation.citationId);
  const check = restored.checkCitation(citation.citationId);
  assert.equal(check.sourceResolvable, true);
  const raw = JSON.parse(readFileSync(path, 'utf8'));
  raw.payload.state.citations[0].fingerprint = 'tampered';
  raw.checksum = digest(raw.payload);
  writeFileSync(path, JSON.stringify(raw));
  assert.throws(() => new Store(path).read(), /无法回查/);
});

test('检索请求必须提供当前商品、语言方向和待翻译段落', t => {
  const { store } = setup(t);
  const mem = memory(store);
  assert.throws(() => parseSearchRequest({ ...request(), productId: '' }), /商品编号/);
  assert.throws(() => parseSearchRequest({ ...request(), sourceText: '   ' }), /待翻译段落/);
  assert.throws(() => parseSearchRequest({ ...request(), targetLanguage: 'zh' }), /必须不同/);
  assert.throws(() => mem.search({ ...request(), productId: 'unknown-product' }), /商品未登记/);
});
