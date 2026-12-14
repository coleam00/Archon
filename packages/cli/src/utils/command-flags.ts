type Values = Record<string, unknown>;

/** Reads a schedule's `--interval`, falling back to the command's default. */
export function parseIntervalSeconds(values: Values, fallback: number): number {
  const interval = values.interval === undefined ? fallback : Number(values.interval);
  if (!Number.isSafeInteger(interval) || interval <= 0)
    throw new Error('--interval must be a positive integer in seconds');
  return interval;
}
