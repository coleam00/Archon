/**
 * When a start whose preparation failed is prepared again: how often, after which pauses, and how
 * that is said. Stored on the start's binding by the put-back (`resetStartBindingPreparation`) and
 * enforced by the claim (`claimStartBindingPreparation`). Which failures it is for is core's
 * `mayPassOnRetry`.
 */
import { z } from 'zod';

/** `attempts` preparations of a start have failed, and no next one begins before `at`. */
export const preparationRetrySchema = z.object({
  attempts: z.number().int().positive(),
  at: z.string(),
});
export type PreparationRetry = z.infer<typeof preparationRetrySchema>;

/** A start a drain put back to be prepared again: `problem` is why its last preparation failed. */
export const retryingStartSchema = z.object({
  startId: z.string().nullable(),
  receiptId: z.string(),
  bindingId: z.string(),
  hostId: z.string(),
  workflow: z.string(),
  problem: z.string(),
  retry: preparationRetrySchema,
});
export type RetryingStart = z.infer<typeof retryingStartSchema>;

/** The pause after each failed preparation. One more failure than there are pauses refuses the start. */
const PAUSES_MS = [15_000, 60_000, 180_000] as const;

/**
 * How long after its time a start may still wait before attention lists it: a server or wake watch
 * that runs takes it within seconds, so by then nothing on the install does.
 */
const OVERDUE_AFTER_MS = 120_000;

/** The retry a preparation that failed at `now` gets, or undefined when it was the last one. */
export function nextPreparationRetry(
  previous: PreparationRetry | null,
  now: Date
): PreparationRetry | undefined {
  const failed = previous?.attempts ?? 0;
  const pause = PAUSES_MS.at(failed);
  if (pause === undefined) return undefined;
  return { attempts: failed + 1, at: new Date(now.getTime() + pause).toISOString() };
}

/** Whether the next preparation may not begin yet. */
export function retryAhead(retry: PreparationRetry | null, now: Date): boolean {
  return retry !== null && Date.parse(retry.at) > now.getTime();
}

/** When attention lists the start if nothing prepared it until then, in epoch milliseconds. */
export function retryOverdueAt(retry: PreparationRetry): number {
  return Date.parse(retry.at) + OVERDUE_AFTER_MS;
}

/** The end of a sentence about the start: "it is <this>". */
export function preparationRetryText({ attempts, at }: PreparationRetry): string {
  return `prepared again from ${at}, as attempt ${String(attempts + 1)} of ${String(PAUSES_MS.length + 1)}`;
}
