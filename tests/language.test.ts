import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { tokenize, segment, excerpt, normalize } from '../src/text.js';
import { parseCaption, parseCatalog, parseGlossary, TermMatcher } from '../src/glossary.js';
import { quantities, compareQuantities } from '../src/quantities.js';
import { Analyzer } from '../src/analyzer.js';
import type { Caption, SegmentAnalysis } from '../src/model.js';
import { align } from '../src/alignment.js';

function sample(name: string): any {
  return JSON.parse(readFileSync('samples/' + name + '.json', 'utf8'));
}
const glossary = parseGlossary(sample('glossary'));
const catalog = parseCatalog(sample('catalog'), glossary);
const matcher = new TermMatcher(glossary);
const analyzer = new Analyzer(glossary, catalog);

test('标准化保留原文字位置，包括非 BMP 字符', () => {
  const text = '🧦 ＣＯＴＴＯＮ café';
  const tokens = tokenize(text, 'en');
  assert.equal(tokens[0].surface, '🧦');
  assert.equal(tokens[0].end, 2);
  assert.equal(tokens[1].key, 'cotton');
  assert.equal(tokens[2].key, 'café');
  for (const token of tokens) {
    assert.equal(excerpt(text, token), token.surface);
  }
});

test('英文带连字符或撇号的词保留整体', () => {
  const text = "women’s water-resistant socks";
  const tokens = tokenize(text, 'en');
  assert.deepEqual(tokens.map(x => x.key), ["women's", 'water-resistant', 'socks']);
  assert.equal(tokens[0].start, 0);
  assert.equal(tokens[1].start, 8);
  assert.equal(tokens[2].end, text.length);
});

test('中文逐字匹配但标点和数字单独保留', () => {
  const text = '棉袜，１２双。';
  const tokens = tokenize(text, 'zh');
  assert.deepEqual(tokens.map(x => x.key), ['棉','袜',',','12','双','。']);
  assert.equal(tokens[3].surface, '１２');
  assert.equal(tokens[3].start, 3);
  assert.equal(tokens[3].end, 5);
});

test('组合音标经过规范化后仍可引用原始字符串', () => {
  const raw = 'algodón';
  assert.equal(normalize(raw, 'es'), 'algodón');
  const [token] = tokenize(raw, 'es');
  assert.equal(token.key, 'algodón');
  assert.equal(token.surface, raw);
  assert.equal(token.end, raw.length);
});

test('句段切分区分小数点和结束标点', () => {
  const text = 'Length 2.5 cm. Weight 3 g.\n Dr. Lee says yes!';
  const ss = segment(text, 'en');
  assert.deepEqual(ss.map(s => s.text), ['Length 2.5 cm.', 'Weight 3 g.', 'Dr. Lee says yes!']);
  for (const item of ss) {
    assert.equal(text.slice(item.start, item.end), item.text);
    for (const token of item.tokens) {
      assert.equal(text.slice(token.start, token.end), token.surface);
    }
  }
});

test('连续句末标点和引号维持同一原句', () => {
  const text = '“棉袜？”  有货！\r\n 礼盒。';
  const parts = segment(text, 'zh');
  assert.deepEqual(parts.map(s => s.text), ['“棉袜？”', '有货！', '礼盒。']);
  assert.deepEqual(parts.map(s => s.index), [0, 1, 2]);
  assert.equal(parts[2].end, text.length);
});

test('仅标点没有有效句段，并限制对齐规模', () => {
  assert.deepEqual(segment(' ？！\n...', 'zh'), []);
  assert.throws(() => segment('一。'.repeat(161), 'zh'), /最多支持/);
  assert.throws(() => segment('一'.repeat(20001), 'zh'), /超过/);
});

test('术语的完整表达优先于重叠短词', () => {
  const text = '纯棉袜子，羊毛。';
  const term = matcher.analyze(segment(text, 'zh'), 'zh');
  assert.deepEqual(term.matches.map(m => m.concept), ['cotton', 'sock', 'wool']);
  assert.deepEqual(term.matches.map(m => m.text), ['纯棉', '袜子', '羊毛']);
  assert.equal(term.matches[1].start, 2);
  assert.equal(term.ambiguities.length, 0);
});

test('英文术语匹配完整 token 而不误认词内片段', () => {
  const text = 'Cotton socks, cottonwood.';
  const hits = matcher.analyze(segment(text, 'en'), 'en');
  assert.deepEqual(hits.matches.map(m => m.concept), ['cotton','sock']);
  assert.equal(hits.matches[0].text, 'Cotton');
  assert.equal(hits.matches[1].end, 12);
});

test('不同概念占同一表达时保留候选而不选任意一个', () => {
  const fixture = sample('glossary');
  fixture.concepts[1].phrases.push({ language:'en', text:'cotton' });
  const index = new TermMatcher(parseGlossary(fixture));
  const result = index.analyze(segment('cotton socks', 'en'), 'en');
  assert.equal(result.matches.length, 1);
  assert.equal(result.matches[0].concept, 'sock');
  assert.equal(result.ambiguities[0].text, 'cotton');
  assert.deepEqual(result.ambiguities[0].concepts, ['cotton','wool']);
});

test('规范词表拒绝重复编号、无效引用和同语言重复词形', () => {
  const repeated = sample('glossary');
  repeated.concepts.push(repeated.concepts[0]);
  assert.throws(() => parseGlossary(repeated), /重复/);
  const badRef = sample('glossary');
  badRef.concepts[0].incompatible = ['absent'];
  assert.throws(() => parseGlossary(badRef), /无效/);
  const repeatedPhrase = sample('glossary');
  repeatedPhrase.concepts[0].phrases.push({language:'en', text:'COTTON'});
  assert.throws(() => parseGlossary(repeatedPhrase), /重复/);
});

test('目录必须引用有效概念，数量名称唯一', () => {
  const raw = sample('catalog');
  raw[0].requiredConcepts.push('unknown');
  assert.throws(() => parseCatalog(raw, glossary), /未登记的术语/);
  const bad = sample('catalog');
  bad[0].allowedConcepts = ['wool'];
  assert.throws(() => parseCatalog(bad, glossary), /可表达术语/);
  const duplicate = sample('catalog');
  duplicate[0].quantities.push(duplicate[0].quantities[0]);
  assert.throws(() => parseCatalog(duplicate, glossary), /重复/);
});

test('数量提取和单位换算保留精确位置', () => {
  const text = '十二双袜，20厘米，1公斤。';
  const numbers = segment(text, 'zh').flatMap(s => quantities(s, 'zh'));
  assert.deepEqual(numbers.map(x => x.normalized), [24, 200, 1000]);
  assert.deepEqual(numbers.map(x => x.kind), ['count','length','mass']);
  for (const q of numbers) {
    assert.equal(text.slice(q.start,q.end),q.text);
  }
});

test('西班牙语千位分隔和小数逗号', () => {
  const text = '1.200 piezas; 1,2 m; 2 semanas.';
  const numbers = segment(text,'es').flatMap(s => quantities(s,'es'));
  assert.deepEqual(numbers.map(q => q.normalized), [1200,1200,14]);
  assert.equal(numbers[1].kind,'length');
  assert.equal(numbers[2].kind,'duration');
});

test('最长数量单位消除前缀冲突', () => {
  const text = '2 dozens of pairs, 3 inches, 20 mm.';
  const actual = segment(text,'en').flatMap(s => quantities(s,'en'));
  assert.equal(actual[0].unit,'dozen-pair');
  assert.equal(actual[0].normalized,48);
  assert.equal(actual[1].normalized,76.19999999999999);
  assert.equal(actual[2].normalized,20);
});

test('数量配对不把同一译文数值重复用来满足两个原文值', () => {
  const left = quantities(segment('2 pairs and 2 pairs','en')[0],'en');
  const right = quantities(segment('4 pieces','en')[0],'en');
  const result = compareQuantities(left,right);
  assert.equal(result.confirmed.length,1);
  assert.equal(result.missing.length,1);
  assert.equal(result.changed.length,0);
  assert.equal(result.unexpected.length,0);
});

test('数量变化、类别缺失与新增分别输出', () => {
  const left = quantities(segment('12 pairs, 3 days, 3 cm','en')[0],'en');
  const right = quantities(segment('12 pieces, 30 mm, 2 kg','en')[0],'en');
  const result = compareQuantities(left,right);
  assert.equal(result.changed.length,1);
  assert.equal(result.changed[0][0].normalized,24);
  assert.equal(result.changed[0][1].normalized,12);
  assert.equal(result.confirmed.length,1);
  assert.equal(result.missing[0].kind,'duration');
  assert.equal(result.unexpected[0].kind,'mass');
});

test('相同数量的不同比例单位不产生差异', () => {
  const pairs = [
    ['2 dozen pairs','48 pieces'],
    ['1 kg','1000 g'],
    ['1 week','7 days'],
    ['2 cm','20 mm'],
  ];
  for (const [a,b] of pairs) {
    const source=quantities(segment(a,'en')[0],'en');
    const target=quantities(segment(b,'en')[0],'en');
    const result=compareQuantities(source,target);
    assert.equal(result.confirmed.length,1);
    assert.equal(result.changed.length,0);
  }
});

function scan(text:string,lang:'zh'|'en'): SegmentAnalysis {
  const sentences=segment(text,lang);
  const terms=matcher.analyze(sentences,lang);
  return {
    sentences,
    mentions:terms.matches,
    ambiguities:terms.ambiguities,
    quantities:sentences.flatMap(s=>quantities(s,lang)),
  };
}

test('一对多句段对齐保留全部来源索引', () => {
  const source=scan('棉袜子，12双。','zh');
  const target=scan('Cotton socks. 24 pieces.','en');
  const result=align(source,target);
  assert.equal(result.pairs.length,1);
  assert.deepEqual(result.pairs[0].source,[0]);
  assert.deepEqual(result.pairs[0].target,[0,1]);
  assert.ok(result.pairs[0].similarity>0.8);
});

test('无对应侧的句段形成空映射而非虚构语义', () => {
  const source=scan('棉袜。礼盒。','zh');
  const result=align(source,scan('','en'));
  assert.deepEqual(result.pairs.map(x=>x.source),[[0],[1]]);
  assert.deepEqual(result.pairs.map(x=>x.target),[[],[]]);
  assert.ok(result.score>2);
});

test('无任何语义线索的短句不会被判为强对应', () => {
  const result=align(scan('您好！','zh'),scan('Hello!','en'));
  assert.equal(result.pairs.length,1);
  assert.ok(result.pairs[0].similarity<0.55);
});

test('正确译文通过术语与数量校对，并可复现同一报告指纹', () => {
  const caption=parseCaption(sample('correct'));
  const a=analyzer.analyze(caption);
  const b=analyzer.analyze(caption);
  assert.equal(a.fingerprint,b.fingerprint);
  assert.equal(a.glossaryVersion,glossary.version);
  assert.equal(a.findings.filter(f=>f.severity==='blocking').length,0);
  assert.deepEqual(a.source.quantities.map(x=>x.normalized),a.target.quantities.map(x=>x.normalized));
});

test('错误译文同时指出材料和包装数量问题', () => {
  const caption=parseCaption(sample('incorrect'));
  const report=analyzer.analyze(caption);
  const codes=report.findings.map(x=>x.code);
  assert.ok(codes.includes('missing-term'));
  assert.ok(codes.includes('unexpected-term'));
  assert.ok(codes.includes('quantity-changed'));
  const finding=report.findings.find(x=>x.code==='quantity-changed')!;
  assert.equal(excerpt(caption.sourceText,finding.source[0]),'12双');
  assert.equal(excerpt(caption.targetText,finding.target[0]),'12 pieces');
  assert.equal(finding.severity,'blocking');
});

test('西语译文使用不同书写单位仍保持语义一致', () => {
  const result=analyzer.analyze(parseCaption(sample('scarf')));
  assert.equal(result.findings.filter(x=>x.severity==='blocking').length,0);
  assert.equal(result.target.quantities[0].normalized,1200);
  assert.ok(result.target.mentions.some(m=>m.concept==='silk'));
});

test('原文错误无法通过忠实复制到译文来放行', () => {
  const original=parseCaption(sample('correct'));
  const changed:Caption={...original,sourceText:'棉袜子，六双。长度20厘米。',targetText:'Cotton socks, 12 pieces. Length 20 cm.'};
  const report=analyzer.analyze(changed);
  assert.ok(report.findings.some(x=>x.code==='catalog-source-mismatch' && x.related.includes('package')));
  assert.equal(report.findings.some(x=>x.code==='quantity-changed'),false);
});

test('分析拒绝未经目录登记的商品和无有效正文', () => {
  const c=parseCaption(sample('correct'));
  assert.throws(()=>analyzer.analyze({...c,productId:'unknown'}),/商品未登记/);
  assert.throws(()=>analyzer.analyze({...c,targetText:'！！！'}),/没有可分析/);
  assert.throws(()=>parseCaption({...c,targetLanguage:'zh'}),/必须不同/);
});

test('译文多加相斥材料的具体位置可以追溯', () => {
  const input=parseCaption(sample('correct'));
  const c={...input,targetText:'Winter cotton wool socks, 24 pieces. Length 200 mm.'};
  const result=analyzer.analyze(c);
  const conflicting=result.findings.find(f=>f.code==='incompatible-term')!;
  assert.ok(conflicting);
  assert.deepEqual(conflicting.related,['cotton','wool']);
  assert.deepEqual(conflicting.target.map(x=>excerpt(c.targetText,x)),['cotton','wool']);
});
