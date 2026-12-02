import { type Language, type QuantityKind, type Quantity, type Sentence } from './model.js';
import { normalize } from './text.js';

interface Unit {
  name: string;
  kind: QuantityKind;
  factor: number;
  forms: Record<Language, string[]>;
}

const units: Unit[] = [
  { name: 'piece', kind: 'count', factor: 1,
    forms: { zh: ['件', '个', '只'], en: ['pieces', 'piece', 'pcs'], es: ['pieza', 'piezas', 'unidades'] } },
  { name: 'pair', kind: 'count', factor: 2,
    forms: { zh: ['双', '对'], en: ['pair', 'pairs'], es: ['par', 'pares'] } },
  { name: 'dozen', kind: 'count', factor: 12,
    forms: { zh: ['打'], en: ['dozen', 'dozens'], es: ['docena', 'docenas'] } },
  { name: 'dozen-pair', kind: 'count', factor: 24,
    forms: { zh: ['打双'], en: ['dozen pairs', 'dozens of pairs'], es: ['docena de pares', 'docenas de pares'] } },
  { name: 'mm', kind: 'length', factor: 1,
    forms: { zh: ['毫米', 'mm'], en: ['mm', 'millimeter', 'millimeters'], es: ['mm', 'milímetros', 'milímetro'] } },
  { name: 'cm', kind: 'length', factor: 10,
    forms: { zh: ['厘米', 'cm'], en: ['cm', 'centimeter', 'centimeters'], es: ['cm', 'centímetros', 'centímetro'] } },
  { name: 'm', kind: 'length', factor: 1000,
    forms: { zh: ['米', 'm'], en: ['m', 'meter', 'meters'], es: ['m', 'metro', 'metros'] } },
  { name: 'inch', kind: 'length', factor: 25.4,
    forms: { zh: ['英寸'], en: ['inch', 'inches', 'in'], es: ['pulgada', 'pulgadas'] } },
  { name: 'gram', kind: 'mass', factor: 1,
    forms: { zh: ['克', 'g'], en: ['gram', 'grams', 'g'], es: ['gramo', 'gramos', 'g'] } },
  { name: 'kg', kind: 'mass', factor: 1000,
    forms: { zh: ['千克', '公斤', 'kg'], en: ['kilogram', 'kilograms', 'kg'], es: ['kilogramo', 'kilogramos', 'kg'] } },
  { name: 'day', kind: 'duration', factor: 1,
    forms: { zh: ['天', '日'], en: ['day', 'days'], es: ['día', 'días'] } },
  { name: 'week', kind: 'duration', factor: 7,
    forms: { zh: ['周', '星期'], en: ['week', 'weeks'], es: ['semana', 'semanas'] } },
];

const chineseDigits = new Map([
  ['零', 0], ['〇', 0], ['一', 1], ['二', 2], ['两', 2], ['三', 3],
  ['四', 4], ['五', 5], ['六', 6], ['七', 7], ['八', 8], ['九', 9],
]);

const powers = new Map([
  ['十', 10], ['百', 100], ['千', 1000], ['万', 10000],
]);

function chineseNumber(input: string): number | null {
  if (![...input].some(c => powers.has(c))) {
    if (![...input].every(c => chineseDigits.has(c))) {
      return null;
    }
    return Number([...input].map(c => chineseDigits.get(c)).join(''));
  }
  let current = 0;
  let section = 0;
  let total = 0;
  let lastPower = Infinity;
  for (const character of input) {
    if (chineseDigits.has(character)) {
      current = chineseDigits.get(character)!;
      continue;
    }
    const power = powers.get(character);
    if (!power) {
      return null;
    }
    if (power === 10000) {
      total += (section + current || 1) * power;
      section = 0;
      current = 0;
      lastPower = Infinity;
      continue;
    }
    if (power >= lastPower) {
      return null;
    }
    lastPower = power;
    section += (current || 1) * power;
    current = 0;
  }
  return total + section + current;
}

function numberValue(text: string, language: Language): number | null {
  const normalized = normalize(text, language);
  if (/^[零〇一二两三四五六七八九十百千万]+$/u.test(normalized)) {
    return chineseNumber(normalized);
  }
  let candidate = normalized;
  if (language === 'es') {
    if (/^\d{1,3}(?:\.\d{3})+(?:,\d+)?$/.test(candidate)) {
      candidate = candidate.replace(/\./g, '');
    }
    candidate = candidate.replace(',', '.');
  } else {
    if (/^\d{1,3}(?:,\d{3})+(?:\.\d+)?$/.test(candidate)) {
      candidate = candidate.replace(/,/g, '');
    }
  }
  if (!/^\d+(?:\.\d+)?$/.test(candidate)) {
    return null;
  }
  const parsed = Number(candidate);
  return Number.isFinite(parsed) && parsed >= 0 && parsed <= 1e9 ? parsed : null;
}

interface Pattern {
  unit: Unit;
  expression: RegExp;
}

function escape(pattern: string): string {
  return pattern.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

const patternCache = new Map<Language, Pattern[]>();

function patterns(language: Language): Pattern[] {
  const existing = patternCache.get(language);
  if (existing) {
    return existing;
  }
  const alternatives = units.flatMap(unit =>
    unit.forms[language].map(form => ({ unit, form })),
  ).sort((a, b) => b.form.length - a.form.length);
  const compiled = alternatives.map(({ unit, form }) => ({
    unit,
    expression: new RegExp(
      '^\\s*' + escape(form).replace(/ /g, '\\s+')
      + (language === 'zh' && /\p{Script=Han}$/u.test(form) ? '' : '(?![\\p{L}\\p{M}])'),
      'iu',
    ),
  }));
  patternCache.set(language, compiled);
  return compiled;
}

const numeric = /[0-9０-９]+(?:[.,，．][0-9０-９]+)*|[零〇一二两三四五六七八九十百千万]+/gu;

export function quantities(sentence: Sentence, language: Language): Quantity[] {
  const text = sentence.text;
  const result: Quantity[] = [];
  // Matching is done on original text so offsets always refer to the input.
  const search = new RegExp(numeric.source, numeric.flags);
  for (const match of text.matchAll(search)) {
    const index = match.index!;
    if (language !== 'zh' && index > 0 && /[\p{L}\p{N}]/u.test(text[index - 1])) {
      continue;
    }
    const value = numberValue(match[0], language);
    if (value === null) {
      continue;
    }
    const suffix = text.slice(index + match[0].length);
    const possible = patterns(language);
    for (const { unit, expression } of possible) {
      const found = suffix.match(expression);
      if (!found) {
        continue;
      }
      const end = index + match[0].length + found[0].length;
      result.push({
        start: sentence.start + index,
        end: sentence.start + end,
        text: text.slice(index, end),
        kind: unit.kind,
        unit: unit.name,
        value,
        normalized: value * unit.factor,
      });
      break;
    }
  }
  return result;
}

export function equivalent(left: number, right: number): boolean {
  const tolerance = Math.max(0.000001, Math.abs(left) * 1e-8);
  return Math.abs(left - right) <= tolerance;
}

export interface QuantityComparison {
  confirmed: [Quantity, Quantity][];
  changed: [Quantity, Quantity][];
  missing: Quantity[];
  unexpected: Quantity[];
}

export function compareQuantities(source: Quantity[], target: Quantity[]): QuantityComparison {
  const confirmed: [Quantity, Quantity][] = [];
  const changed: [Quantity, Quantity][] = [];
  const unused = new Set(target.map((_, index) => index));
  const unmatched: Quantity[] = [];
  for (const number of source) {
    const found = target.findIndex((item, index) =>
      unused.has(index) && item.kind === number.kind && equivalent(item.normalized, number.normalized));
    if (found < 0) {
      unmatched.push(number);
    } else {
      confirmed.push([number, target[found]]);
      unused.delete(found);
    }
  }
  const missing: Quantity[] = [];
  for (const number of unmatched) {
    const possible = [...unused].filter(index => target[index].kind === number.kind);
    if (possible.length === 0) {
      missing.push(number);
      continue;
    }
    const found = possible.reduce((best, index) =>
      Math.abs(target[index].normalized - number.normalized) <
      Math.abs(target[best].normalized - number.normalized) ? index : best);
    changed.push([number, target[found]]);
    unused.delete(found);
  }
  return {
    confirmed,
    changed,
    missing,
    unexpected: [...unused].map(index => target[index]),
  };
}
