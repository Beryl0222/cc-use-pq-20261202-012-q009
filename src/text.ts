import { type Language, type Span, type Token, type Sentence, fail } from './model.js';

const letter = /[\p{L}\p{M}]/u;
const han = /\p{Script=Han}/u;
const digit = /[0-9０-９]/u;
const whitespace = /\s/u;
const connector = /['’\-]/u;

interface Character extends Span {
  surface: string;
}

function characters(text: string): Character[] {
  const result: Character[] = [];
  let offset = 0;
  for (const char of text) {
    result.push({ surface: char, start: offset, end: offset + char.length });
    offset += char.length;
  }
  return result;
}

export function normalize(text: string, language: Language): string {
  let output = text.normalize('NFKC');
  output = output.replace(/[’‘]/g, "'");
  output = output.replace(/[‐‑‒–—]/g, '-');
  if (language !== 'zh') {
    output = output.toLocaleLowerCase(language);
    output = output.normalize('NFC');
  }
  return output;
}

function characterKind(value: string): Token['kind'] {
  if (han.test(value)) {
    return 'han';
  }
  if (digit.test(value)) {
    return 'number';
  }
  if (letter.test(value)) {
    return 'word';
  }
  return 'punctuation';
}

function numericSeparator(value: string): boolean {
  return value === '.' || value === ',' || value === '．' || value === '，';
}

function joinsWord(input: Character[], index: number): boolean {
  const current = input[index].surface;
  if (characterKind(current) === 'word') {
    return true;
  }
  return connector.test(current)
    && index + 1 < input.length
    && characterKind(input[index + 1].surface) === 'word';
}

function joinsNumber(input: Character[], index: number): boolean {
  if (digit.test(input[index].surface)) {
    return true;
  }
  return numericSeparator(input[index].surface)
    && index + 1 < input.length
    && digit.test(input[index + 1].surface);
}

export function tokenize(text: string, language: Language, base = 0): Token[] {
  const units = characters(text);
  const result: Token[] = [];
  for (let i = 0; i < units.length;) {
    if (whitespace.test(units[i].surface)) {
      i++;
      continue;
    }
    const begin = i;
    const kind = characterKind(units[i].surface);
    i++;
    if (kind === 'word') {
      while (i < units.length && joinsWord(units, i)) {
        i++;
      }
    } else if (kind === 'number') {
      while (i < units.length && joinsNumber(units, i)) {
        i++;
      }
    }
    const first = units[begin];
    const last = units[i - 1];
    const surface = text.slice(first.start, last.end);
    result.push({
      surface,
      key: normalize(surface, language),
      kind,
      start: base + first.start,
      end: base + last.end,
    });
  }
  return result;
}

const sentenceEnd = /[。！？!?]/u;
const closeQuote = /[」』”’"')\]]/u;
const abbreviations = new Set(['mr', 'mrs', 'ms', 'dr', 'sr', 'sra', 'etc', 'aprox', 'no']);

function periodEnds(text: string, offset: number): boolean {
  const before = text.slice(0, offset);
  const after = text.slice(offset + 1);
  if (/\d$/u.test(before) && /^\d/u.test(after)) {
    return false;
  }
  const word = before.match(/([a-zA-Z]+)$/)?.[1]?.toLowerCase();
  if (word && abbreviations.has(word)) {
    return false;
  }
  if (word?.length === 1 && /^\s+[A-Z]/u.test(after)) {
    return false;
  }
  return true;
}

function trimSpan(text: string, start: number, end: number): Span | null {
  while (start < end && whitespace.test(text[start])) {
    start++;
  }
  while (end > start && whitespace.test(text[end - 1])) {
    end--;
  }
  return end > start ? { start, end } : null;
}

export function segment(text: string, language: Language): Sentence[] {
  if (text.length > 20000) {
    fail('TEXT_TOO_LONG', '文案超过 20000 字符');
  }
  const result: Sentence[] = [];
  let start = 0;
  function push(end: number): void {
    const span = trimSpan(text, start, end);
    if (span) {
      const body = text.slice(span.start, span.end);
      const tokens = tokenize(body, language, span.start);
      if (tokens.some(token => token.kind !== 'punctuation')) {
        result.push({
          ...span,
          index: result.length,
          text: body,
          tokens,
        });
      }
    }
    start = end;
  }
  for (let cursor = 0; cursor < text.length; cursor++) {
    const char = text[cursor];
    if (char === '\n' || char === '\r') {
      push(cursor);
      start = cursor + 1;
      continue;
    }
    if (sentenceEnd.test(char) || (char === '.' && periodEnds(text, cursor))) {
      let end = cursor + 1;
      while (end < text.length && (
        sentenceEnd.test(text[end])
        || text[end] === '.'
        || closeQuote.test(text[end])
      )) {
        end++;
      }
      push(end);
      cursor = end - 1;
    }
  }
  push(text.length);
  if (result.length > 160) {
    fail('TOO_MANY_SENTENCES', '单篇文案最多支持 160 个有效句段');
  }
  return result;
}

export function phraseKeys(text: string, language: Language): string[] {
  return tokenize(text, language).map(token => token.key);
}

export function nonPunctuationLength(tokens: Token[]): number {
  return tokens.filter(token => token.kind !== 'punctuation').length;
}

export function excerpt(text: string, span: Span): string {
  if (!Number.isInteger(span.start) || !Number.isInteger(span.end)
      || span.start < 0 || span.end > text.length || span.end <= span.start) {
    fail('INVALID_SPAN', '文字位置超出原文');
  }
  return text.slice(span.start, span.end);
}
