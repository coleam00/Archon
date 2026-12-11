/**
 * When the host sends a forge call again. A call is repeated only when repeating is safe:
 * a read that failed `unavailable`, and, for a run-owned caller, a call refused as
 * `rate_limited` that applied nothing. A write is never repeated past any other failure.
 */
import type { z } from 'zod';
import { rateLimitBackoffUntil } from '@archon/paths/rate-limit-backoff';
import {
  isMutationRequest,
  type forgeOperationAuditSchema,
  type ForgeMutationRequest,
  type ForgeRequest,
  type ForgeResponse,
} from './operations';

/** The longest the host waits out a rate limit: GitHub's primary window is one hour, plus skew. */
export const LIMIT_WAIT_CAP_MS = 65 * 60_000;
/** Added to a reported reset: `x-ratelimit-reset` has one-second granularity, and the host's clock can trail the forge's. */
const LIMIT_RESEND_MARGIN_MS = 2_000;

/**
 * When the host may resend a call the forge refused as `rate_limited`, in epoch ms, or
 * undefined when it must not. A refused call applied nothing, so it is the only unit proven
 * safe to resend: a read, or a write whose `mutation.outcome` is `refused`. A write whose
 * outcome is `outcome_unknown`, `verification_failed` or missing is never resent. A wait
 * past `capMs` is not taken: the call fails at once with the refusal.
 */
function limitWaitUntil(
  request: ForgeRequest,
  response: ForgeResponse,
  now: number,
  capMs: number
): number | undefined {
  if (response.ok || response.error.kind !== 'rate_limited') return undefined;
  if (isMutationRequest(request) && response.mutation?.outcome !== 'refused') return undefined;
  const { retryAt } = response.error;
  // With no reported reset, the same jittered backoff a provider rate limit waits. A reported
  // reset that has already passed (a slow answer, or a host clock ahead of the forge's) waits
  // the margin from now: it is not a missing reset, and the backoff would stall the node for
  // minutes, while the margin covers the skew that can make a live limit look past.
  const deadline =
    retryAt === undefined
      ? rateLimitBackoffUntil(now)
      : Math.max(now, Date.parse(retryAt)) + LIMIT_RESEND_MARGIN_MS;
  return deadline - now > capMs ? undefined : deadline;
}

/** The waits before each repeat of a read; their count is the number of repeats. */
const READ_RETRY_DELAYS_MS = [1_000, 2_000, 4_000];

/**
 * Run a read, repeating it from its start while it fails `unavailable`. A read changes
 * nothing, so a repeat is safe. A `rate_limited` read is not repeated here: a few seconds
 * never outlast a forge limit and each repeat spends the limited token; a run-owned caller
 * waits it out instead ({@link limitWaitUntil}). The request type excludes every mutation,
 * so a write cannot be passed here.
 */
export async function retryRead(
  read: Exclude<ForgeRequest, ForgeMutationRequest>,
  run: (read: Exclude<ForgeRequest, ForgeMutationRequest>) => Promise<ForgeResponse>,
  sleep: (ms: number) => Promise<unknown>
): Promise<{ response: ForgeResponse; retries: number }> {
  for (let retries = 0; ; retries++) {
    const response = await run(read);
    const delay = READ_RETRY_DELAYS_MS[retries];
    if (response.ok || response.error.kind !== 'unavailable' || delay === undefined)
      return { response, retries };
    await sleep(delay);
  }
}

/** How a rate-limit wait ended: it ran its length, or something stopped it first. */
export type LimitWaitEnd = 'elapsed' | 'interrupted';

/**
 * The answer to a call once any rate limit it hit is waited out: `first` itself, unless
 * `onLimitWait` is given and {@link limitWaitUntil} allows a resend. Then the refused
 * attempt is handed to `onLimitWait` before the wait (a wait it cannot record is not
 * taken), and the result of one resend is the answer: a second refusal waits no more.
 * A wait that `waitForLimit` reports `interrupted` answers with `first`, the refusal, so
 * a caller stopped mid-wait still gets the typed limit; nothing was sent twice. A wait
 * longer than `limitWaitCapMs` ({@link LIMIT_WAIT_CAP_MS} unless the caller can host less)
 * is not taken.
 */
export async function waitOutLimit<
  R extends { response: ForgeResponse; audit: z.infer<typeof forgeOperationAuditSchema> },
>(
  request: ForgeRequest,
  first: R,
  options: {
    onLimitWait?: (refused: R['audit']) => Promise<void>;
    now?: () => number;
    waitForLimit?: (ms: number) => Promise<LimitWaitEnd>;
    limitWaitCapMs?: number;
  },
  resend: () => Promise<R>
): Promise<R> {
  const {
    onLimitWait,
    now = Date.now,
    waitForLimit = sleepOut,
    limitWaitCapMs = LIMIT_WAIT_CAP_MS,
  } = options;
  if (!onLimitWait) return first;
  const deadline = limitWaitUntil(request, first.response, now(), limitWaitCapMs);
  if (deadline === undefined) return first;
  try {
    await onLimitWait({ ...first.audit, limitWait: { until: new Date(deadline).toISOString() } });
  } catch {
    // Not swallowed: the caller gets the refusal and records it as any answer, failing
    // loudly there (`archon forge` exits 2) when the record still cannot be written.
    return first;
  }
  if ((await waitForLimit(Math.max(0, deadline - now()))) === 'interrupted') return first;
  return resend();
}

async function sleepOut(ms: number): Promise<LimitWaitEnd> {
  await Bun.sleep(ms);
  return 'elapsed';
}
