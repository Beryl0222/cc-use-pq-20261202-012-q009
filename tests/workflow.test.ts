import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Analyzer } from '../src/analyzer.js';
import { parseCaption, parseGlossary, parseCatalog } from '../src/glossary.js';
import { Store } from '../src/store.js';
import { Workflow, summarize } from '../src/workflow.js';
import { reviewView, inventory, filterFindings, publicationIndex, exportPublications } from '../src/review-view.js';
import { digest } from '../src/signature.js';
import type { Caption } from '../src/model.js';

function sample(name: string): any {
  return JSON.parse(readFileSync('samples/' + name + '.json', 'utf8'));
}
const glossary = parseGlossary(sample('glossary'));
const catalog = parseCatalog(sample('catalog'), glossary);
const analyzer = new Analyzer(glossary, catalog);
const good = parseCaption(sample('correct'));
const bad = parseCaption(sample('incorrect'));
const time = '2026-12-02T12:00:00.000Z';

function setup(t: TestContext, engine=analyzer) {
  const path=mkdtempSync(join(tmpdir(),'market-lingo-test-'));
  t.after(()=>rmSync(path,{recursive:true,force:true}));
  const store=new Store(join(path,'state.json'));
  const workflow=new Workflow(store,engine,()=>time);
  return {store,workflow,path:store.path};
}

function publish(workflow:Workflow,id:string,caption:Caption) {
  const document=workflow.create(id,caption);
  const {version,report}=document.revision;
  workflow.requestReview(id,version,report.fingerprint);
  for (const finding of report.findings) {
    assert.equal(finding.severity,'warning');
    workflow.acceptWarning(id,{version,fingerprint:report.fingerprint,findingId:finding.id,reason:'确认为相同语义',reviewer:'测试复核人'});
  }
  return workflow.publish(id,{version,fingerprint:report.fingerprint,reviewer:'测试复核人'});
}

test('新建文案落盘且按版本建立分析和审计',t=>{
  const {store,workflow,path}=setup(t);
  const doc=workflow.create('first',good);
  assert.equal(doc.revision.version,1);
  assert.equal(doc.status,'editing');
  assert.deepEqual(doc.history,[]);
  assert.equal(doc.updatedAt,time);
  const restored=new Workflow(new Store(path),analyzer);
  assert.deepEqual(restored.get('first'),doc);
  assert.equal(store.read().sequence,1);
  assert.equal(store.audit()[0].action,'create');
});

test('重复编号或非法新建不产生额外记录',t=>{
  const {store,workflow}=setup(t);
  const before=workflow.create('first',good);
  assert.throws(()=>workflow.create('first',bad),/已存在/);
  assert.throws(()=>workflow.create('bad id',good),/不支持/);
  assert.throws(()=>workflow.create('invalid',{...good,sourceText:''}),/为空/);
  assert.deepEqual(workflow.get('first'),before);
  assert.equal(store.read().documents.length,1);
  assert.equal(store.audit().length,1);
});

test('编辑版本不能直接发布，过时的报告不能进入复核',t=>{
  const {store,workflow}=setup(t);
  const doc=workflow.create('first',good);
  const fp=doc.revision.report.fingerprint;
  assert.throws(()=>workflow.publish('first',{version:1,fingerprint:fp,reviewer:'复核人'}),/只有复核中/);
  assert.throws(()=>workflow.requestReview('first',1,'wrong'),/分析报告已经变化/);
  assert.equal(workflow.get('first').status,'editing');
  assert.equal(store.audit().length,1);
});

test('阻断问题不能由人工接受来绕过',t=>{
  const {workflow,store}=setup(t);
  const created=workflow.create('wrong',bad);
  const fp=created.revision.report.fingerprint;
  const issue=created.revision.report.findings.find(f=>f.severity==='blocking')!;
  const review=workflow.requestReview('wrong',1,fp);
  assert.equal(review.status,'review');
  assert.throws(()=>workflow.acceptWarning('wrong',{
    version:1,fingerprint:fp,reviewer:'复核人',reason:'接受',findingId:issue.id,
  }),/必须修正文案/);
  assert.throws(()=>workflow.publish('wrong',{version:1,fingerprint:fp,reviewer:'复核人'}),/未解决/);
  assert.equal(store.audit().length,2);
  assert.equal(workflow.get('wrong').revision.decisions.length,0);
});

test('修订译文后新报告生效并保留旧的错误证据',t=>{
  const {workflow,store}=setup(t);
  const created=workflow.create('wrong',bad);
  workflow.requestReview('wrong',1,created.revision.report.fingerprint);
  const changed=workflow.revise('wrong',1,good);
  assert.equal(changed.revision.version,2);
  assert.equal(changed.status,'editing');
  assert.equal(changed.history.length,1);
  assert.equal(changed.history[0].caption.targetText,bad.targetText);
  assert.ok(changed.history[0].report.findings.some(f=>f.code==='quantity-changed'));
  assert.equal(changed.revision.report.findings.filter(f=>f.severity==='blocking').length,0);
  assert.notEqual(changed.revision.report.fingerprint,created.revision.report.fingerprint);
  assert.equal(store.audit().at(-1)?.version,2);
});

test('过时版本无法覆盖新编辑结果或通过复核',t=>{
  const {workflow,store}=setup(t);
  const old=workflow.create('first',bad);
  const current=workflow.revise('first',1,good);
  assert.throws(()=>workflow.revise('first',1,bad),/已经更新/);
  assert.throws(()=>workflow.requestReview('first',1,old.revision.report.fingerprint),/已经更新/);
  assert.throws(()=>workflow.requestReview('first',2,old.revision.report.fingerprint),/报告已经变化/);
  assert.deepEqual(workflow.get('first'),current);
  assert.equal(store.audit().length,2);
});

test('编辑时不能转移商品或语言身份',t=>{
  const {workflow,store}=setup(t);
  workflow.create('first',good);
  assert.throws(()=>workflow.revise('first',1,{...good,productId:'silk-scarf'}),/不能修改/);
  assert.throws(()=>workflow.revise('first',1,{...good,targetLanguage:'es'}),/不能修改/);
  assert.equal(store.audit().length,1);
  assert.equal(workflow.get('first').revision.caption.productId,good.productId);
});

test('无语义锚点的正常宣传语必须由复核人确认',t=>{
  const {workflow}=setup(t);
  const caption={...good,sourceText:good.sourceText+'欢迎关注。',targetText:good.targetText+' Welcome!'};
  const doc=workflow.create('welcome',caption);
  const fp=doc.revision.report.fingerprint;
  const warning=doc.revision.report.findings.find(f=>f.code==='weak-alignment');
  assert.ok(warning);
  assert.equal(warning.severity,'warning');
  workflow.requestReview('welcome',1,fp);
  assert.throws(()=>workflow.publish('welcome',{version:1,fingerprint:fp,reviewer:'复核人'}),/未解决/);
  const confirmed=workflow.acceptWarning('welcome',{
    version:1,fingerprint:fp,findingId:warning.id,reviewer:'复核人',reason:'欢迎语语义一致',
  });
  assert.ok(confirmed.revision.decisions.some(d=>d.findingId===warning.id && d.reason==='欢迎语语义一致'));
  assert.throws(()=>workflow.acceptWarning('welcome',{
    version:1,fingerprint:fp,findingId:warning.id,reviewer:'复核人',reason:'再次接受',
  }),/已经复核/);
});

test('新版重新分析后旧警告确认不沿用',t=>{
  const {workflow}=setup(t);
  const caption={...good,sourceText:good.sourceText+'欢迎关注。',targetText:good.targetText+' Welcome!'};
  const old=workflow.create('welcome',caption);
  workflow.requestReview('welcome',1,old.revision.report.fingerprint);
  const warning=old.revision.report.findings.find(f=>f.code==='weak-alignment')!;
  workflow.acceptWarning('welcome',{
    version:1,fingerprint:old.revision.report.fingerprint,findingId:warning.id,reviewer:'复核人',reason:'已确认',
  });
  const current=workflow.revise('welcome',1,{...caption,targetText:good.targetText+' Hello!'});
  assert.equal(current.history[0].decisions.length,1);
  assert.equal(current.revision.decisions.length,0);
  assert.equal(summarize(current.revision).ready,false);
});

test('词表变化触发发布时的新旧分析核验',t=>{
  const {workflow,store}=setup(t);
  const doc=workflow.create('first',good);
  workflow.requestReview('first',1,doc.revision.report.fingerprint);
  const newGlossary={...glossary,version:'2026-12-b'};
  const newService=new Workflow(store,new Analyzer(newGlossary,catalog),()=>time);
  assert.throws(()=>newService.publish('first',{
    version:1,fingerprint:doc.revision.report.fingerprint,reviewer:'复核人',
  }),/术语或商品约束已变更/);
  assert.equal(newService.get('first').status,'review');
  const revised=newService.revise('first',1,good);
  assert.equal(revised.revision.report.glossaryVersion,'2026-12-b');
  assert.equal(revised.history[0].report.glossaryVersion,glossary.version);
});

test('发布记录可恢复且不可被后续编辑覆盖',t=>{
  const {workflow,path}=setup(t);
  const published=publish(workflow,'first',good);
  const revision=workflow.revise('first',1,bad);
  assert.equal(revision.status,'editing');
  const restored=new Workflow(new Store(path),analyzer);
  assert.deepEqual(restored.published('first',1),published);
  assert.equal(restored.published('first').text,good.targetText);
  assert.equal(restored.get('first').revision.caption.targetText,bad.targetText);
  assert.throws(()=>restored.published('first',2),/尚未发布/);
});

test('两个版本都发布后按历史版本查询对应译文',t=>{
  const {workflow}=setup(t);
  const first=publish(workflow,'first',good);
  const next={...good,targetText:'Winter cotton socks, 12 pairs. Length 20 cm.'};
  const revision=workflow.revise('first',1,next);
  const fp=revision.revision.report.fingerprint;
  workflow.requestReview('first',2,fp);
  for(const warning of revision.revision.report.findings){
    workflow.acceptWarning('first',{version:2,fingerprint:fp,findingId:warning.id,reviewer:'复核人',reason:'确认'});
  }
  const latest=workflow.publish('first',{version:2,fingerprint:fp,reviewer:'复核人'});
  assert.equal(latest.version,2);
  assert.equal(latest.text,next.targetText);
  assert.equal(workflow.published('first').version,2);
  assert.deepEqual(workflow.published('first',1),first);
  assert.equal(workflow.get('first').publications.length,2);
});

test('审计按文案过滤，序号跨文案递增',t=>{
  const {workflow,store}=setup(t);
  workflow.create('a',good);
  workflow.create('b',bad);
  workflow.revise('b',1,good);
  const rows=store.audit();
  assert.deepEqual(rows.map(r=>r.sequence),[1,2,3]);
  assert.deepEqual(rows.map(r=>r.documentId),['a','b','b']);
  assert.deepEqual(store.audit('b').map(r=>r.version),[1,2]);
  assert.deepEqual(store.audit('absent'),[]);
});

test('文件摘要不一致时拒绝加载和覆写',t=>{
  const {workflow,store,path}=setup(t);
  workflow.create('first',good);
  const raw=JSON.parse(readFileSync(path,'utf8'));
  raw.payload.state.sequence=0;
  writeFileSync(path,JSON.stringify(raw));
  const corrupted=readFileSync(path,'utf8');
  assert.throws(()=>store.read(),/摘要校验失败/);
  assert.throws(()=>workflow.create('second',good),/摘要校验失败/);
  assert.equal(readFileSync(path,'utf8'),corrupted);
});

test('即使重新生成摘要，历史发布与原修订不符仍拒绝加载',t=>{
  const {workflow,store,path}=setup(t);
  publish(workflow,'first',good);
  const raw=JSON.parse(readFileSync(path,'utf8'));
  raw.payload.state.documents[0].publications[0].text='不一致';
  raw.checksum=digest(raw.payload);
  writeFileSync(path,JSON.stringify(raw));
  assert.throws(()=>store.read(),/历史文案版本不一致/);
});

test('活动进程持有的状态锁不能被另一个写入者删除',t=>{
  const {workflow,store,path}=setup(t);
  workflow.create('first',good);
  const lock={pid:process.pid,token:'another-session',createdAt:time};
  writeFileSync(path+'.lock',JSON.stringify(lock));
  assert.throws(()=>workflow.create('second',good),/占用状态文件/);
  assert.throws(()=>store.recoverLock(),/进程仍存在/);
  assert.deepEqual(JSON.parse(readFileSync(path+'.lock','utf8')),lock);
  assert.equal(workflow.list().length,1);
});

test('无活动进程的旧锁可经显式检查恢复',t=>{
  const {workflow,store,path}=setup(t);
  workflow.create('first',good);
  writeFileSync(path+'.lock',JSON.stringify({pid:2147483647,token:'old-lock',createdAt:time}));
  assert.throws(()=>workflow.create('second',good),/占用状态文件/);
  assert.equal(store.recoverLock(),true);
  assert.equal(store.recoverLock(),false);
  workflow.create('second',good);
  assert.equal(store.read().documents.length,2);
  assert.equal(store.read().sequence,2);
});

test('审阅视图精确摘取各故障证据并标注位置',t=>{
  const {workflow}=setup(t);
  const doc=workflow.create('first',bad);
  const view=reviewView(doc);
  const conflict=view.findings.find(x=>x.code==='quantity-changed')!;
  assert.deepEqual(conflict.sourceQuotes,['12双']);
  assert.deepEqual(conflict.targetQuotes,['12 pieces']);
  assert.equal(conflict.decision,null);
  const targetRows=view.pairs.flatMap(pair=>pair.target);
  assert.ok(targetRows.some(s=>s.highlights.some(h=>h.findingIds.includes(conflict.id))));
  for(const row of targetRows){
    assert.equal(row.highlights.map(h=>h.text).join(''),row.sentence);
  }
});

test('库存区分编辑、复核和已经发布，并按商品汇总',t=>{
  const {workflow}=setup(t);
  workflow.create('incorrect',bad);
  const doc=workflow.create('review',good);
  workflow.requestReview('review',1,doc.revision.report.fingerprint);
  publish(workflow,'approved',good);
  const summary=inventory(workflow.list())[0];
  assert.equal(summary.productId,good.productId);
  assert.equal(summary.documents,3);
  assert.equal(summary.drafts,1);
  assert.equal(summary.inReview,1);
  assert.equal(summary.published,1);
  assert.ok(summary.blocking>=3);
});

test('导出只包含已发布的译文，不会拿最新未发布稿替换',t=>{
  const {workflow}=setup(t);
  publish(workflow,'approved',good);
  workflow.revise('approved',1,bad);
  workflow.create('unpublished',bad);
  const rows=publicationIndex(workflow.list());
  assert.equal(rows.length,1);
  assert.equal(rows[0].version,1);
  assert.equal(rows[0].text,good.targetText);
  assert.equal(rows[0].documentId,'approved');
  assert.deepEqual(publicationIndex(workflow.list(),'silk-scarf'),[]);
  const csv=exportPublications(rows);
  assert.ok(csv.includes(good.targetText));
  assert.ok(!csv.includes(bad.targetText));
});

test('CSV 能无损转义引号和换行',t=>{
  const {workflow}=setup(t);
  const publication=publish(workflow,'approved',good);
  const rows=publicationIndex(workflow.list());
  rows[0].text='Cotton "socks"\n24 pieces';
  const csv=exportPublications(rows);
  assert.ok(csv.includes('"Cotton ""socks""\n24 pieces"'));
  assert.ok(csv.endsWith('\r\n'));
  assert.equal(workflow.published('approved').text,publication.text);
});

test('不同修订的比较指出移除的业务问题',t=>{
  const {workflow}=setup(t);
  workflow.create('first',bad);
  workflow.revise('first',1,good);
  const result=workflow.compare('first',1,2);
  assert.ok(result.removed.some(f=>f.code==='quantity-changed'));
  assert.ok(result.removed.some(f=>f.code==='missing-term'));
  assert.equal(result.before.version,1);
  assert.equal(result.after.version,2);
  assert.throws(()=>workflow.compare('first',2,1),/需要两个/);
  assert.throws(()=>workflow.compare('first',1,3),/需要两个/);
});

test('过滤问题时可按类别和严重程度查到同一证据',t=>{
  const {workflow}=setup(t);
  const doc=workflow.create('first',bad);
  const found=filterFindings(doc,{code:'quantity-changed',severity:'blocking',unresolvedOnly:true});
  assert.equal(found.length,1);
  assert.deepEqual(found[0].sourceQuotes,['12双']);
  assert.deepEqual(filterFindings(doc,{code:'quantity-changed',severity:'warning'}),[]);
});
