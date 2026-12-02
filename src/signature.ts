import { createHash } from 'node:crypto';

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(canonical);
  }
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value)
        .filter(([, v]) => v !== undefined)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([key, v]) => [key, canonical(v)]),
    );
  }
  return value;
}

export function stableJson(value: unknown): string {
  const output = JSON.stringify(canonical(value));
  if (output === undefined) {
    throw new Error('不能序列化空内容');
  }
  return output;
}

export function digest(value: unknown): string {
  return createHash('sha256')
    .update(stableJson(value), 'utf8')
    .digest('hex');
}
