import { z } from 'zod';
import { providerFailureSchema } from './failure';

/** One model request, before a provider turn or workflow node aggregates usage. */
export const modelCallUsageSchema = z.object({
  /** Provider-native identity; absent when the SDK does not expose it. */
  responseId: z.string().optional(),
  provider: z.string().optional(),
  model: z.string().optional(),
  /** Gross input, including cache reads and writes. Output includes reasoning. */
  input: z.number().int().nonnegative(),
  output: z.number().int().nonnegative(),
  cacheRead: z.number().int().nonnegative().optional(),
  cacheWrite: z.number().int().nonnegative().optional(),
});
export type ModelCallUsage = z.infer<typeof modelCallUsageSchema>;

/** Token usage statistics from AI provider responses. */
export const tokenUsageSchema = z.object({
  /** Gross prompt input, including cache reads and writes reported separately. */
  input: z.number(),
  output: z.number(),
  /** Provider-reported cached input. Absent means unsupported or unknown; zero is known. */
  cacheRead: z.number().optional(),
  /** Provider-reported cache-creation input. Absent means unsupported or unknown; zero is known. */
  cacheWrite: z.number().optional(),
  /**
   * Set only by aggregation (`mergeTokenUsage` below), never by a provider.
   * When true the cache axes on this usage are a FLOOR: at least one contributing usage did
   * not report that axis, so true cache use is at least the reported total and
   * `input - cacheRead - cacheWrite` is an UPPER bound on full-price input rather than an
   * exact figure. Absent means the cache totals are complete, or that no axis is present
   * at all (#2662).
   */
  cachePartial: z.literal(true).optional(),
  /** Total of gross input, output, and any provider-reported reasoning tokens. */
  total: z.number().optional(),
  cost: z.number().optional(),
  /**
   * Request-level evidence, one entry per model request. Absent means no request
   * breakdown is available. Never reconstructed from aggregate token counts.
   */
  calls: z.array(modelCallUsageSchema).optional(),
  /**
   * Some contributing usage had no request breakdown, so `calls`, when present, does not
   * cover the totals. May appear without `calls`.
   */
  callsPartial: z.literal(true).optional(),
});
export type TokenUsage = z.infer<typeof tokenUsageSchema>;

/** Concrete model identifier reported by a provider after a request completes. */
export const resolvedModelSchema = z.object({ id: z.string() });
export type ResolvedModel = z.infer<typeof resolvedModelSchema>;

/**
 * Why a turn stopped, in ACP's `StopReason` names. A provider omits a native reason it
 * cannot map rather than inventing one.
 */
export const providerStopReasonSchema = z.enum([
  'end_turn',
  'max_tokens',
  'max_turn_requests',
  'refusal',
  'cancelled',
]);
export type ProviderStopReason = z.infer<typeof providerStopReasonSchema>;

/** Characters of a session id that may appear outside the node record. */
export const SESSION_PREVIEW_LENGTH = 8;

/**
 * A session id can resume a conversation, so streams and logs carry only this preview.
 * The full id is written to the node record alone.
 */
export function sessionPreview(sessionId: string): string {
  return sessionId.slice(0, SESSION_PREVIEW_LENGTH);
}

/** The terminal result of one provider turn. Providers stream it as the `result` chunk. */
export const providerResultSchema = z.object({
  /** Required on every non-failing turn of a provider that declares `sessionResume`. */
  sessionId: z.string().optional(),
  /**
   * The turn of `sessionId` this result ended on. A later fork can name it
   * (`forkAtTurnId`), so turns added to the session since stay out of the fork.
   */
  turnId: z.string().min(1).optional(),
  /** Complete reply for this result, when the runtime reports it. */
  text: z.string().optional(),
  /** Usage of this result; consumers sum it unless any result reports tokensUnknown. */
  tokens: tokenUsageSchema.optional(),
  /**
   * This result's token measurement is unavailable. Consumers must discard earlier
   * token totals and keep the same aggregate unknown across subsequent queries.
   * Omission alone means no measurement was reported and does not invalidate a total.
   */
  tokensUnknown: z.literal(true).optional(),
  structuredOutput: z.unknown().optional(),
  /**
   * The provider's classification of a failed turn. Present means the turn failed, and the
   * engine decides retry from `failure.class` rather than from any error text.
   */
  failure: providerFailureSchema.optional(),
  /** Untyped failure marker. A provider that reports `failure` still sets it until every reader moves. */
  isError: z.boolean().optional(),
  errorSubtype: z.string().optional(),
  /** SDK-provided error detail strings. Populated when isError is true. */
  errors: z.array(z.string()).optional(),
  cost: z.number().optional(),
  /** Why the turn stopped, mapped from the SDK's native reason; absent when it has no ACP name. */
  stopReason: providerStopReasonSchema.optional(),
  numTurns: z.number().optional(),
  /** Concrete model reported by the provider; omitted when its SDK does not expose one. */
  resolvedModel: resolvedModelSchema.optional(),
  /**
   * Outcome of a session-resume attempt, so a failed resume is observable
   * instead of silently continuing with a fresh (cold) session:
   *   - `true`   a resume was requested and the prior session was restored
   *   - `false`  a resume was requested but the provider fell back to fresh
   *   - omitted  no resume was requested
   * Set only when `resumeSessionId` was passed. Consumers (the dag-executor)
   * use `false` to surface a warning rather than swallow the loss.
   */
  resumed: z.boolean().optional(),
  /**
   * Set only on a failed result of a turn that asked to resume a session, when the provider
   * confirmed through a structured check (never the vendor's error text) that the session no
   * longer exists, and the rejection did no model work. The engine may retry the turn once on
   * a fresh session; a provider that cannot tell leaves it out.
   */
  sessionNotFound: z.literal(true).optional(),
});
export type ProviderResult = z.infer<typeof providerResultSchema>;

/**
 * Sum usages into one aggregate, keeping every cache figure that was actually reported.
 *
 * `input` and `output` always sum across every entry. Each cache axis sums over only the
 * entries that define it and is emitted when at least one did, so a silent contributor
 * NARROWS the total instead of erasing it; `cachePartial` then marks the result as a floor.
 * Withholding the axis entirely, as this once did, left gross `input` standing beside no
 * cache context at all and read as "nothing was cached" (#2662).
 *
 * An axis no entry reports stays absent, which already encodes "unknown" — that case is not
 * flagged. The two axes are decided independently.
 *
 * Pure by design: callers own validation and logging, because their contexts differ (persisted
 * JSON in @archon/core, non-finite guarding in @archon/workflows). Entries are expected to have
 * finite `input`/`output` already; `total` and `cost` are not aggregated here.
 */
export function mergeTokenUsage(usages: readonly TokenUsage[]): TokenUsage | undefined {
  if (usages.length === 0) return undefined;
  const merged: TokenUsage = {
    input: usages.reduce((sum, usage) => sum + usage.input, 0),
    output: usages.reduce((sum, usage) => sum + usage.output, 0),
  };
  // A contribution that is itself a floor keeps the whole aggregate a floor.
  let partial = usages.some(usage => usage.cachePartial === true);
  for (const axis of ['cacheRead', 'cacheWrite'] as const) {
    const reporters = usages.filter(usage => usage[axis] !== undefined);
    if (reporters.length === 0) continue;
    merged[axis] = reporters.reduce((sum, usage) => sum + (usage[axis] ?? 0), 0);
    if (reporters.length < usages.length) partial = true;
  }
  if (partial && (merged.cacheRead !== undefined || merged.cacheWrite !== undefined)) {
    merged.cachePartial = true;
  }
  // `calls` follows the same rule as a cache axis: kept when any entry reports it, and an
  // entry without it makes the aggregate partial. With no reporter at all, absence already
  // says "no breakdown", unless an entry itself carried `callsPartial`.
  const callReporters = usages.filter(usage => usage.calls !== undefined);
  if (callReporters.length > 0) merged.calls = callReporters.flatMap(usage => usage.calls ?? []);
  if (
    usages.some(usage => usage.callsPartial === true) ||
    (callReporters.length > 0 && callReporters.length < usages.length)
  ) {
    merged.callsPartial = true;
  }
  return merged;
}

/** Usage summed across the `result` chunks of one turn. */
export interface ResultUsageTotal {
  cost?: number;
  tokens?: TokenUsage;
  /** Some result reported `tokensUnknown`; `tokens` then stays undefined for the whole turn. */
  tokensUnknown?: true;
}

/**
 * The one rule for whether a provider-reported cost counts: a finite number of zero or
 * more. Anything else (negative, NaN, infinite, not a number) is no cost. Callers keep
 * their own reaction to an invalid cost: a warn, a partial marker, an unavailable reason.
 */
export function reportedCostUsd(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;
}

/**
 * Add one `result` chunk to a turn's running total. A turn can stream several results
 * (Claude sends another when background agents finish), and each carries only its own
 * usage. Unknown tokens stay unknown, as the `tokensUnknown` contract requires. A
 * non-finite token count, or a cost `reportedCostUsd` rejects, contributes nothing. Pure,
 * so callers own logging.
 */
export function addResultUsage(
  total: ResultUsageTotal,
  result: Pick<ProviderResult, 'cost' | 'tokens' | 'tokensUnknown'>
): ResultUsageTotal {
  const next: ResultUsageTotal = {};
  if (total.tokensUnknown === true || result.tokensUnknown === true) {
    next.tokensUnknown = true;
  } else {
    const incoming = finiteTokenUsage(result.tokens);
    // The first result passes through untouched; merging is only for the second onward.
    const tokens =
      total.tokens === undefined || incoming === undefined
        ? (total.tokens ?? incoming)
        : mergeTokenUsage([total.tokens, incoming]);
    if (tokens) next.tokens = tokens;
  }
  const incoming = reportedCostUsd(result.cost);
  const cost = incoming === undefined ? total.cost : (total.cost ?? 0) + incoming;
  if (cost !== undefined) next.cost = cost;
  return next;
}

function finiteTokenUsage(tokens: TokenUsage | undefined): TokenUsage | undefined {
  return tokens !== undefined && Number.isFinite(tokens.input) && Number.isFinite(tokens.output)
    ? tokens
    : undefined;
}
