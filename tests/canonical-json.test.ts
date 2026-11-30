import { describe, expect, it } from 'vitest';
import { canonicalJson } from '../src/lib/canonical-json';

describe('canonicalJson', () => {
  it('gives the same string regardless of key order', () => {
    expect(canonicalJson({ b: 2, a: 1 })).toBe(canonicalJson({ a: 1, b: 2 }));
  });

  it('sorts keys inside nested objects and arrays', () => {
    const a = { order: { total: 10, id: 'x' }, items: [{ qty: 1, sku: 's1' }] };
    const b = { items: [{ sku: 's1', qty: 1 }], order: { id: 'x', total: 10 } };
    expect(canonicalJson(a)).toBe(canonicalJson(b));
  });

  it('keeps array order (order matters in arrays)', () => {
    expect(canonicalJson([1, 2])).not.toBe(canonicalJson([2, 1]));
  });
});
