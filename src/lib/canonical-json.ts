/**
 * JSON.stringify with object keys sorted at every level.
 *
 * Why: {"a":1,"b":2} and {"b":2,"a":1} are the same data but different strings.
 * We hash request bodies to detect an Idempotency-Key being reused with a different body,
 * so the same data must always produce the same string.
 */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(sortKeys(value));
}

function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(sortKeys);
  }
  if (value !== null && typeof value === 'object') {
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(value).sort()) {
      sorted[key] = sortKeys((value as Record<string, unknown>)[key]);
    }
    return sorted;
  }
  return value;
}
