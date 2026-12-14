/**
 * How often scheduled cleanup runs: `archon serve`'s cleanup cycle, and the run-file
 * retention pass that cycle and `archon workflow wake --watch` both run. Each reader reads
 * it once, at its start; a bad value throws there.
 */

export function readPositiveIntegerEnv(
  name: string,
  defaultValue: number,
  maximum = Number.MAX_SAFE_INTEGER
): number {
  const value = process.env[name];
  if (value === undefined) return defaultValue;
  const parsed = /^\d+$/.test(value.trim()) ? Number(value) : NaN;
  if (!Number.isSafeInteger(parsed) || parsed <= 0 || parsed > maximum) {
    const limit = maximum === Number.MAX_SAFE_INTEGER ? '' : `; maximum is ${String(maximum)}`;
    throw new Error(
      `${name} must be a positive integer; received ${JSON.stringify(value)}${limit}`
    );
  }
  return parsed;
}

/** `CLEANUP_INTERVAL_HOURS`, default 6. */
export function cleanupIntervalHours(): number {
  // Runtime timers clamp delays above the signed 32-bit millisecond limit to 1 ms.
  return readPositiveIntegerEnv(
    'CLEANUP_INTERVAL_HOURS',
    6,
    Math.floor(2_147_483_647 / (60 * 60 * 1000))
  );
}
