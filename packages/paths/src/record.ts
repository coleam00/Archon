/**
 * Whether a value is a non-null, non-array object, so its keys can be read. There
 * is no prototype check: class instances such as a Date pass too.
 */
export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
