import {
  type Alignment, type SegmentAnalysis, type SegmentPair,
  type Sentence, type Quantity, contains, fail,
} from './model.js';
import { nonPunctuationLength } from './text.js';
import { equivalent } from './quantities.js';

interface Features {
  indices: number[];
  terms: Set<string>;
  numbers: Quantity[];
  length: number;
}

interface Transition {
  takeSource: number;
  takeTarget: number;
  penalty: number;
}

interface Cell {
  cost: number;
  prevSource: number;
  prevTarget: number;
  similarity: number;
  localCost: number;
}

const moves: Transition[] = [
  { takeSource: 1, takeTarget: 1, penalty: 0 },
  { takeSource: 1, takeTarget: 2, penalty: 0.18 },
  { takeSource: 2, takeTarget: 1, penalty: 0.18 },
  { takeSource: 1, takeTarget: 0, penalty: 1.1 },
  { takeSource: 0, takeTarget: 1, penalty: 1.1 },
];

function features(analysis: SegmentAnalysis, offset: number, size: number): Features {
  const sentences = analysis.sentences.slice(offset, offset + size);
  const record: Features = {
    indices: sentences.map(s => s.index),
    terms: new Set<string>(),
    numbers: [],
    length: 0,
  };
  for (const sentence of sentences) {
    record.length += nonPunctuationLength(sentence.tokens);
    for (const item of analysis.mentions) {
      if (contains(sentence, item)) {
        record.terms.add(item.concept);
      }
    }
    for (const item of analysis.quantities) {
      if (contains(sentence, item)) {
        record.numbers.push(item);
      }
    }
  }
  return record;
}

function featureTable(segments: SegmentAnalysis): Map<string, Features> {
  const result = new Map<string, Features>();
  for (let i = 0; i <= segments.sentences.length; i++) {
    const limit = Math.min(segments.sentences.length - i, 2);
    for (let size = 0; size <= limit; size++) {
      result.set(i + ':' + size, features(segments, i, size));
    }
  }
  return result;
}

function conceptScore(a: Set<string>, b: Set<string>): number | null {
  const all = new Set([...a, ...b]);
  if (!all.size) {
    return null;
  }
  let common = 0;
  for (const id of a) {
    if (b.has(id)) {
      common++;
    }
  }
  return common / all.size;
}

function numberScore(a: Quantity[], b: Quantity[]): number | null {
  const count = Math.max(a.length, b.length);
  if (!count) {
    return null;
  }
  const used = new Set<number>();
  let same = 0;
  for (const number of a) {
    const index = b.findIndex((other, i) =>
      !used.has(i) && other.kind === number.kind && equivalent(other.normalized, number.normalized));
    if (index >= 0) {
      same++;
      used.add(index);
    }
  }
  return same / count;
}

function lengthScore(a: Features, b: Features, ratio: number): number {
  const relative = (a.length + 1) / (b.length + 1) / ratio;
  return 1 / (1 + Math.abs(Math.log(relative)));
}

function similarity(source: Features, target: Features, ratio: number): number {
  if (!source.indices.length || !target.indices.length) {
    return 0;
  }
  const scores: [number | null, number][] = [
    [conceptScore(source.terms, target.terms), 0.65],
    [numberScore(source.numbers, target.numbers), 0.25],
    [lengthScore(source, target, ratio), 0.10],
  ];
  let weight = 0;
  let value = 0;
  for (const [score, factor] of scores) {
    if (score !== null) {
      weight += factor;
      value += factor * score;
    }
  }
  if (!source.terms.size && !target.terms.size && !source.numbers.length && !target.numbers.length) {
    // Equal lengths alone are weak evidence of a semantic correspondence.
    return 0.42 * (value / weight);
  }
  return value / weight;
}

function gapCost(feature: Features): number {
  return 0.10 * Math.min(5, feature.terms.size + feature.numbers.length);
}

function scoreMove(source: Features, target: Features, move: Transition, ratio: number): [number, number] {
  const score = similarity(source, target, ratio);
  if (source.indices.length && target.indices.length) {
    return [1 - score + move.penalty, score];
  }
  return [move.penalty + gapCost(source) + gapCost(target), score];
}

function totalWords(sentences: Sentence[]): number {
  return sentences.reduce((total, sentence) => total + nonPunctuationLength(sentence.tokens), 0);
}

export function align(source: SegmentAnalysis, target: SegmentAnalysis): Alignment {
  const m = source.sentences.length;
  const n = target.sentences.length;
  if (m > 160 || n > 160) {
    fail('TOO_MANY_SENTENCES', '对齐输入超过允许的句段数量');
  }
  const ratio = (totalWords(source.sentences) + 1) / (totalWords(target.sentences) + 1);
  const left = featureTable(source);
  const right = featureTable(target);
  const table: (Cell | undefined)[][] = Array.from(
    { length: m + 1 },
    () => new Array<Cell>(n + 1),
  );
  table[0][0] = {
    cost: 0,
    prevSource: -1,
    prevTarget: -1,
    similarity: 0,
    localCost: 0,
  };
  for (let i = 0; i <= m; i++) {
    for (let j = 0; j <= n; j++) {
      const cell = table[i][j];
      if (!cell) {
        continue;
      }
      for (const move of moves) {
        const nextI = i + move.takeSource;
        const nextJ = j + move.takeTarget;
        if (nextI > m || nextJ > n) {
          continue;
        }
        const a = left.get(i + ':' + move.takeSource)!;
        const b = right.get(j + ':' + move.takeTarget)!;
        const [cost, similarity] = scoreMove(a, b, move, ratio);
        const total = cell.cost + cost;
        const existing = table[nextI][nextJ];
        if (!existing || total < existing.cost - 1e-10) {
          table[nextI][nextJ] = {
            cost: total,
            prevSource: i,
            prevTarget: j,
            similarity,
            localCost: cost,
          };
        }
      }
    }
  }
  const pairs: SegmentPair[] = [];
  let i = m;
  let j = n;
  const score = table[m][n]!.cost;
  while (i || j) {
    const cell = table[i][j]!;
    pairs.push({
      source: source.sentences.slice(cell.prevSource, i).map(sentence => sentence.index),
      target: target.sentences.slice(cell.prevTarget, j).map(sentence => sentence.index),
      similarity: cell.similarity,
      cost: cell.localCost,
    });
    i = cell.prevSource;
    j = cell.prevTarget;
  }
  pairs.reverse();
  return { pairs, score };
}
