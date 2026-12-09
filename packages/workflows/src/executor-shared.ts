/**
 * Retry classification, subprocess failure formatting and completion-signal detection
 * shared by the executors.
 */
import { existsSync } from 'node:fs';
import { escapeRegExp } from '@archon/paths/regexp';
import type { ExecNode, DagNode, NodeOutput, WorkflowExecutionResult } from './schemas';
import type { ProviderFailure } from '@archon/provider-contract';
import type { ExecutionOutput, NodeFailureKind } from './schemas/node-execution';
import type { ForgeLimit } from './schemas/forge-limit';
import { transitiveDepsLookup } from './depends-on';
import type { hostSpawnFailure, RawSubprocessRejection } from './subprocess';

// ─── Retry Classification ────────────────────────────────────────────────────

/** Retry budget for rate-limited failures, replacing the node's own maxRetries when one is seen. */
export const RATE_LIMIT_MAX_RETRIES = 5;

export const OVERLOAD_MAX_RETRIES = 5;
const OVERLOAD_RETRY_DELAY_MS = 45_000;
const OVERLOAD_MAX_DELAY_MS = 300_000;

/** Flat delay center for rate-limit retries; jitter widens it to ±50% in {@link getRetryDelayMs}. */
export const RATE_LIMIT_RETRY_DELAY_MS = 45_000;

/**
 * Center of the wait after a rate limit outlasts its retries and the provider gave no reset;
 * jitter widens it to ±50% in {@link rateLimitResumeAt}.
 */
export const RATE_LIMIT_PAUSE_DELAY_MS = 10 * 60_000;

/**
 * When a run paused by a rate limit tries again, in epoch ms: the reset the provider or the
 * forge reported while it is still ahead, otherwise a jittered backoff so runs limited
 * together do not wake in lockstep. A provider's seconds-scale `retryAfterMs` hint is
 * deliberately not a deadline here: it would wake the run straight into another full retry
 * cycle.
 */
export function rateLimitResumeAt(reportedReset: string | undefined, now: number): number {
  const reset = reportedReset === undefined ? Number.NaN : Date.parse(reportedReset);
  if (reset > now) return reset;
  return now + Math.round(RATE_LIMIT_PAUSE_DELAY_MS * (0.5 + Math.random()));
}

/** A provider failure the provider-limit wait can pause a run on: a rate or usage limit. */
export type ProviderLimitFailure = ProviderFailure & { class: 'rate_limited' | 'quota_exhausted' };

export function isProviderLimit(
  failure: ProviderFailure | undefined
): failure is ProviderLimitFailure {
  return failure?.class === 'rate_limited' || failure?.class === 'quota_exhausted';
}

/** The typed limit fields a failed node output, or an aggregate over failed ones, carries. */
export type FailureLimitFields = Pick<
  Extract<NodeOutput, { state: 'failed' }>,
  'providerFailure' | 'forgeLimit'
>;

/** A limit a failed node hit that the run can wait on, and whose it is. */
export type NodeLimit =
  | { source: 'provider'; failure: ProviderLimitFailure }
  | { source: 'forge'; failure: ForgeLimit };

/**
 * The waitable limit a failed output carries, or undefined. A provider limit wins when
 * both are set, which no producer does: only an exec node records a forge limit, and it
 * records no provider failure.
 */
export function nodeLimitOf(output: FailureLimitFields): NodeLimit | undefined {
  if (isProviderLimit(output.providerFailure))
    return { source: 'provider', failure: output.providerFailure };
  if (output.forgeLimit !== undefined) return { source: 'forge', failure: output.forgeLimit };
  return undefined;
}

/**
 * When the provider-limit wait would try a failed limit again, in epoch ms: a rate limit's
 * {@link rateLimitResumeAt}, a usage limit's reported reset. Undefined for a usage limit
 * without a reported reset, which the run cannot wait on. A forge limit is always a rate
 * limit, so it always has a deadline.
 */
export function limitResumeAt(limit: NodeLimit, now: number): number | undefined {
  if (limit.source === 'forge') return rateLimitResumeAt(limit.failure.retryAt, now);
  const failure = limit.failure;
  if (failure.class === 'rate_limited') return rateLimitResumeAt(failure.resetAt, now);
  return failure.resetAt === undefined ? undefined : Date.parse(failure.resetAt);
}

/**
 * Aggregates forward the original failure object. Share this resolver across one execution
 * pass so each selected deadline, jitter included, survives enclosing aggregates and the
 * final wait.
 */
export function createLimitDeadlineResolver(): (
  limit: NodeLimit,
  now: number
) => number | undefined {
  const deadlines = new WeakMap<NodeLimit['failure'], number>();
  return (limit, now) => {
    const cached = deadlines.get(limit.failure);
    if (cached !== undefined) return cached;
    const deadline = limitResumeAt(limit, now);
    if (deadline !== undefined) deadlines.set(limit.failure, deadline);
    return deadline;
  };
}

/**
 * The failed nodes of one scope that no failure lies upstream of: none of the nodes they
 * transitively depend on failed, whatever state lies between. A failure downstream of
 * another is deferred, whatever caused it: the node may have failed only on its upstream's
 * poisoned output, and nothing typed tells that from a failure of its own. Continuation runs
 * it again with its upstream, so it cannot hold a run in a provider-limit wait: once the
 * upstream succeeds, a failure of its own fails the run.
 */
export function rootFailures(
  nodes: readonly Pick<DagNode, 'id' | 'depends_on'>[],
  outputs: ReadonlyMap<string, NodeOutput>
): { nodeId: string; output: Extract<NodeOutput, { state: 'failed' }> }[] {
  const depsOf = transitiveDepsLookup(nodes);
  const inScope = new Set(nodes.map(node => node.id));
  const failed = (id: string): boolean => inScope.has(id) && outputs.get(id)?.state === 'failed';
  return nodes.flatMap(node => {
    const output = outputs.get(node.id);
    return output?.state === 'failed' && ![...depsOf(node.id)].some(failed)
      ? [{ nodeId: node.id, output }]
      : [];
  });
}

/**
 * The typed limit fields an aggregate node (a loop group, a composed fan-out instance, the
 * fan-out itself) reports for its failed descendants; the provider-limit wait reads only
 * the aggregate's. Callers pass the {@link rootFailures} of a scope, or the fan-out's sibling
 * instances. A lone failure is the aggregate's, unchanged. Several are reported only when
 * every one is a limit of the same source, so the wait never pauses a run beside an
 * unrelated root failure that each continuation would repeat. Provider and forge limits
 * together report nothing, as before forge limits paused runs: the forge-limit wait is
 * admitted only after its audit check (`usageLimitWait`), which a provider deadline winning
 * here would skip. Among limits, a usage limit without a reported reset wins because the
 * run cannot wait on it; otherwise the latest deadline wins. The pass-owned resolver
 * preserves that sample for enclosing aggregates and the final wait.
 */
export function aggregateFailureLimit(
  failures: readonly FailureLimitFields[],
  now: number,
  limitDeadline: ReturnType<typeof createLimitDeadlineResolver>
): FailureLimitFields {
  if (failures.length === 0) return {};
  if (failures.length === 1) return limitFields(failures[0]);
  const limits: { limit: NodeLimit; resumeAt: number | undefined }[] = [];
  for (const failure of failures) {
    const limit = nodeLimitOf(failure);
    if (limit === undefined) return {};
    limits.push({ limit, resumeAt: limitDeadline(limit, now) });
  }
  if (new Set(limits.map(({ limit }) => limit.source)).size > 1) return {};
  const chosen =
    limits.find(limit => limit.resumeAt === undefined) ??
    limits.reduce((latest, limit) =>
      (limit.resumeAt ?? 0) > (latest.resumeAt ?? 0) ? limit : latest
    );
  return chosen.limit.source === 'provider'
    ? { providerFailure: chosen.limit.failure }
    : { forgeLimit: chosen.limit.failure };
}

/** The limit fields of one output, unchanged, without the keys it leaves unset. */
export function limitFields({
  providerFailure,
  forgeLimit,
}: FailureLimitFields): FailureLimitFields {
  return {
    ...(providerFailure !== undefined ? { providerFailure } : {}),
    ...(forgeLimit !== undefined ? { forgeLimit } : {}),
  };
}

export function effectiveRetryMaxRetries(
  configuredMaxRetries: number,
  retryClass: RetryClass | undefined,
  sawRateLimit: boolean
): number {
  return Math.max(
    configuredMaxRetries,
    sawRateLimit ? RATE_LIMIT_MAX_RETRIES : 0,
    retryClass === 'overloaded' ? OVERLOAD_MAX_RETRIES : 0
  );
}

/**
 * Delay before retry attempt N for a failed attempt of this retry class.
 *
 * Rate-limit failures back off FLAT at ~45s ±50% jitter: providers shedding load
 * recover on a minutes-scale window with no retry-after signal (#2706), so exponential
 * from 3s either exhausts before the window opens or over-waits once it does; flat +
 * jitter spreads concurrent nodes apart without thundering-herd re-synchronization.
 * Ordinary failures keep the caller's base × 2^attempt exponential shape.
 */
export function getRetryDelayMs(
  retryClass: RetryClass,
  attempt: number,
  baseDelayMs: number
): number {
  if (retryClass === 'rate_limited') {
    return Math.round(RATE_LIMIT_RETRY_DELAY_MS * (0.5 + Math.random()));
  }
  if (retryClass === 'overloaded') {
    return Math.round(
      Math.min(OVERLOAD_RETRY_DELAY_MS * 2 ** attempt, OVERLOAD_MAX_DELAY_MS) *
        (0.5 + Math.random())
    );
  }
  return baseDelayMs * Math.pow(2, attempt);
}

/** How retry treats a failure; also the failure kinds a provider error can have. */
export type RetryClass = Extract<
  NodeFailureKind,
  'fatal' | 'transient' | 'rate_limited' | 'overloaded' | 'schema_unmet' | 'unknown'
>;

/** The node failure kind a provider's typed failure class maps to. */
export function nodeFailureKindOf(failure: ProviderFailure): RetryClass {
  switch (failure.class) {
    case 'auth':
    case 'quota_exhausted':
    case 'budget_exceeded':
    case 'misconfigured':
      return 'fatal';
    case 'overloaded':
    case 'rate_limited':
    case 'transient':
    case 'schema_unmet':
    case 'unknown':
      return failure.class;
    default: {
      const exhaustive: never = failure.class;
      return exhaustive;
    }
  }
}

/**
 * The retry class of every failure kind. Retry reads only the kind recorded where the
 * failure happened, never the error text: for an exec node that text is the script's own
 * output, so matching it would let whatever a script prints decide whether it re-runs.
 */
const RETRY_CLASS = {
  fatal: 'fatal',
  transient: 'transient',
  rate_limited: 'rate_limited',
  overloaded: 'overloaded',
  unknown: 'unknown',
  // A silent provider stream or a hung subprocess; a fresh attempt is the remedy. Each
  // retry of a hung AI node can wait another full idle_timeout.
  timeout: 'transient',
  // A script's exit is no evidence a re-run helps; `on_error: all` opts in.
  exec_failed: 'unknown',
  // A rejected artifact pointer, an unserialisable value or a broken checkout guard;
  // `on_error: all` opts in. An exec contract failure records `retryable: false`.
  output_contract: 'unknown',
  // A final output that did not meet its schema; a fresh attempt usually gets past it.
  // Retried under `on_error: schema_unmet` or `all`.
  schema_unmet: 'schema_unmet',
  // `fatal` is the class retry never re-runs, even under `on_error: all`.
  config: 'fatal',
  cancelled: 'fatal',
  // A side effect may or may not have happened: nothing runs the node again by itself.
  outcome_unknown: 'fatal',
  // Loop and child failures never reach a retry decision; listed for totality.
  max_iterations: 'unknown',
  child_failed: 'unknown',
} as const satisfies Record<NodeFailureKind, RetryClass>;

/**
 * How retry treats a failed attempt of this kind. A record without a kind (written before
 * `failureKind` existed) is `unknown`: retried only under `on_error: all`.
 */
export function retryClassOf(kind: NodeFailureKind | undefined): RetryClass {
  return RETRY_CLASS[kind ?? 'unknown'];
}

// ─── Subprocess Failure Formatting ───────────────────────────────────────────

/** Max characters of combined stdout+stderr we keep in user-facing and logged fields. */
const SUBPROCESS_ERROR_MAX_CHARS = 2000;

function streamTail(text: string, max: number): string | undefined {
  if (text.length === 0) return undefined;
  return text.length > max ? text.slice(-max) : text;
}

/**
 * The retained evidence copy of ONE subprocess stream (#2967): a tail on the same
 * budget the failure diagnostic spends, marked in place when the head was dropped so
 * a reader can tell truncation from absence. `undefined` for an empty stream.
 *
 * The budget applies per stream here, while `formatSubprocessFailure` splits it
 * across both — that one produces a single diagnostic string, whereas retention keeps
 * stdout and stderr apart (merging them is the bug the workflow-side substitute this
 * replaces had to fix), so a chatty stdout must not evict stderr evidence.
 *
 * Callers pass ALREADY-REDACTED text. This caps; it does not sanitize.
 */
export function retainStreamTail(text: string | undefined): string | undefined {
  const trimmed = (text ?? '').trim();
  if (trimmed.length === 0) return undefined;
  if (trimmed.length <= SUBPROCESS_ERROR_MAX_CHARS) return trimmed;
  return `…[truncated to last ${String(SUBPROCESS_ERROR_MAX_CHARS)} chars]\n${trimmed.slice(
    -SUBPROCESS_ERROR_MAX_CHARS
  )}`;
}

/**
 * A host spawn's failure as the operator reads it, or undefined when it is not one of these.
 * A spawn reports `ENOENT` both for a missing program and for a missing working directory
 * `cwd`, so the directory is checked before the program is blamed.
 */
export function formatHostSpawnFailure(
  failure: ReturnType<typeof hostSpawnFailure>,
  runtime: ExecNode['runtime'],
  command: string,
  label: string,
  cwd: string
): string | undefined {
  if ((failure === 'ENOENT' || failure === 'ENOTDIR') && !existsSync(cwd))
    return `${label} failed: its working directory does not exist: ${cwd}`;
  if (runtime === 'sh' && (failure === 'ENOENT' || failure === 'ENOTDIR')) {
    return (
      `${label} failed: bash executable not found at '${command}'. ` +
      'Set ARCHON_BASH_PATH if Git Bash is installed elsewhere ' +
      '(e.g. user-scope installer at %LOCALAPPDATA%\\Programs\\Git\\bin\\bash.exe).'
    );
  }
  if (failure === 'ENOENT') return `${label} failed: '${command}' executable not found in PATH`;
  if (failure === 'EACCES') return `${label} failed: permission denied (check cwd permissions)`;
  return undefined;
}

const STDERR_LABEL = '[stderr]\n';
const STDOUT_LABEL = '\n[stdout]\n';

function subprocessDiagnostic(
  err: Partial<Pick<RawSubprocessRejection, 'message' | 'commandFailed' | 'outputLimit'>>,
  stderrTail: string | undefined,
  stdoutTail: string | undefined
): string {
  const rawMessage = (err.message ?? '').trim();
  // An output-limit failure's message names the limit and the size reached; its stream
  // tails are a slice of the cut-short output and would explain nothing.
  if (err.outputLimit) return rawMessage;
  if (stderrTail && stdoutTail) return `${STDERR_LABEL}${stderrTail}${STDOUT_LABEL}${stdoutTail}`;
  // Node embeds multiline argv in this message, so none of it is safe as a
  // fallback diagnostic. Actual process output belongs to stdout and stderr.
  const hasCommandFailedPrefix = err.commandFailed || rawMessage.startsWith('Command failed:');
  return (
    stderrTail ||
    stdoutTail ||
    (hasCommandFailedPrefix ? 'no diagnostic output' : rawMessage || 'unknown error')
  );
}

/**
 * Produce a concise, diagnostic-first summary of a failed subprocess.
 *
 * User-visible output strips Node's `"Command failed: <cmd>"` prefix (which for
 * inline scripts contains the full script body) and includes a jointly capped
 * tail of stderr and stdout — stderr keeps budget priority, stdout gets the
 * remainder, so scripts that report failure context on stdout stay visible.
 * Log fields expose a controlled, tail-truncated subset — never the full `err`
 * object, to prevent Pino's default error serializer from emitting three copies
 * of the script body (`err.message`, `err.stack`, `err.cmd`).
 */
export function formatSubprocessFailure(
  err: Partial<
    Pick<
      RawSubprocessRejection,
      'message' | 'stderr' | 'stdout' | 'code' | 'killed' | 'commandFailed' | 'outputLimit'
    >
  >,
  label: string
): SubprocessFailure {
  const { stderrTail, stdoutTail } = subprocessStreamTails(
    (err.stderr ?? '').trim(),
    (err.stdout ?? '').trim()
  );
  const diagnostic = subprocessDiagnostic(err, stderrTail, stdoutTail);

  const truncated =
    diagnostic.length > SUBPROCESS_ERROR_MAX_CHARS
      ? diagnostic.slice(-SUBPROCESS_ERROR_MAX_CHARS) + '\n…[truncated]'
      : diagnostic;

  const errorCode = typeof err.code === 'string' ? err.code : undefined;
  const codeSuffix =
    typeof err.code === 'number'
      ? ` [exit ${String(err.code)}]`
      : errorCode
        ? ` [error ${errorCode}]`
        : '';

  const exitCode = typeof err.code === 'number' ? err.code : undefined;
  return {
    userMessage: `${label} failed${codeSuffix}: ${truncated}`,
    logFields: {
      exitCode,
      errorCode,
      killed: err.killed === true,
      stderrTail,
      stdoutTail,
      ...(err.outputLimit ? { outputLimit: err.outputLimit } : {}),
    },
    exitCode,
    capturedOutput: capturedStdout(err.stdout ?? ''),
  };
}

/**
 * A subprocess failure, split by consumer: `userMessage` and `logFields` are diagnostics
 * (trimmed, one budget shared by both streams); `exitCode` and `capturedOutput` are the
 * structured values a failed exec node persists.
 */
interface SubprocessFailure {
  userMessage: string;
  logFields: Record<string, unknown>;
  /** The process's numeric exit status. Absent when it never produced one (spawn error). */
  exitCode: number | undefined;
  /** Stdout as the node's output, or undefined when the process wrote none. */
  capturedOutput: ExecutionOutput | undefined;
}

/**
 * Stdout kept as the failed node's output: untrimmed, so what a consumer reads is what
 * the process wrote, and cut to its last `SUBPROCESS_ERROR_MAX_CHARS` characters. A cut
 * is reported through `persisted.truncated`, because the head is gone.
 */
function capturedStdout(stdout: string): ExecutionOutput | undefined {
  if (stdout.length === 0) return undefined;
  if (stdout.length <= SUBPROCESS_ERROR_MAX_CHARS) return { text: stdout };
  const tail = stdout.slice(-SUBPROCESS_ERROR_MAX_CHARS);
  return {
    text: tail,
    persisted: { text: tail, truncated: true, originalBytes: Buffer.byteLength(stdout, 'utf8') },
  };
}

function subprocessStreamTails(stderr: string, stdout: string) {
  // Well-behaved scripts print failure context to stdout, so both streams share
  // the cap. stderr keeps budget priority; the leftover goes to stdout, and each
  // stream is labelled only when both are present. The budget accounts for the
  // label overhead so the joined diagnostic never truncates away a label.
  const bothPresent = stderr.length > 0 && stdout.length > 0;
  const labelsOverhead = bothPresent ? STDERR_LABEL.length + STDOUT_LABEL.length : 0;
  const halfCap = Math.floor(SUBPROCESS_ERROR_MAX_CHARS / 2);
  const stderrTail = streamTail(stderr, bothPresent ? halfCap : SUBPROCESS_ERROR_MAX_CHARS);
  const stdoutTail = streamTail(
    stdout,
    SUBPROCESS_ERROR_MAX_CHARS - labelsOverhead - (stderrTail?.length ?? 0)
  );

  return { stderrTail, stdoutTail };
}

// ─── Completion Signal Detection ────────────────────────────────────────────

/**
 * Detect whether the AI output contains a completion signal.
 *
 * Supports three formats, checked in order:
 * 1. <promise>SIGNAL</promise> - Recommended; prevents false positives in prose
 * 2. <anytag>SIGNAL</anytag> - Any XML-wrapped tag; case-insensitive on tag names
 * 3. Plain SIGNAL - Backwards compatibility; only as the final standalone line
 *
 * Tag matching uses a backreference (\1) so opening and closing tag names must
 * agree — `<COMPLETE>X</done>` is not treated as a completion, which avoids
 * false positives when the AI interleaves tags in prose.
 *
 * Plain signal detection requires the final line to contain only the signal.
 */
export function detectCompletionSignal(output: string, signal: string): boolean {
  // Check for XML-like tag wrapping with matching open/close names: <tag>SIGNAL</tag>.
  // Catches <promise>COMPLETE</promise>, <COMPLETE>ALL_CLEAN</COMPLETE>, <done>X</done>.
  // The `([a-zA-Z][\w-]*)` capture plus `</\1>` backreference requires tag names to match.
  const xmlWrappedPattern = new RegExp(
    `<([a-zA-Z][\\w-]*)[^>]*>\\s*${escapeRegExp(signal)}\\s*</\\1>`,
    'i'
  );
  if (xmlWrappedPattern.test(output)) {
    return true;
  }
  // The plain form counts only as the trimmed final line, and the final line is
  // computed with string operations rather than a pattern: a matcher that has to
  // enumerate its own tolerated line endings gets one of them wrong (a single
  // trailing newline was tolerated where two broke the match). Trailing blank
  // lines and whitespace are an artifact of streaming, never a signal.
  const lines = output.trimEnd().split('\n');
  const finalLine = (lines[lines.length - 1] ?? '').trim();
  return finalLine === signal;
}

/**
 * Name the completion channels a loop declared, for the max-iterations failure
 * message (#2563).
 *
 * `loop.until` became optional once `until_bash` alone could end a loop, so a
 * message hard-coding `without completion signal '<until>'` prints `undefined`
 * for a deterministic-only loop and names a channel the author never declared.
 * Both loop variants read this so they can never describe the same loop
 * differently — the divergence between them is exactly what #2563 asked to fix.
 *
 * The schema guarantees at least one channel, so the empty case is unreachable;
 * it is handled rather than asserted because this is only an error message.
 */
export function describeUnmetCompletion(control: {
  until?: string;
  until_bash?: string;
  until_field?: string;
}): string {
  const channels: string[] = [];
  if (control.until) channels.push(`completion signal '${control.until}'`);
  if (control.until_bash) channels.push("a passing 'until_bash' check");
  if (control.until_field) channels.push(`'${control.until_field}' ever being true`);
  if (channels.length === 0) return 'without a completion channel';
  return `without ${channels.join(' or ')}`;
}

/**
 * Strip internal completion signal tags before sending to user-facing output.
 * Always strips `<promise>…</promise>` (any content). When `until` is provided,
 * also strips any XML-wrapped form of that signal with matching tag names
 * (e.g. `<COMPLETE>ALL_CLEAN</COMPLETE>`). Mismatched tag names are left alone
 * so regular prose (`<note>ALL_CLEAN</warning>`) isn't accidentally rewritten.
 */
export function stripCompletionTags(content: string, until?: string): string {
  let result = content.replace(/<promise>[\s\S]*?<\/promise>/gi, '');
  if (until) {
    // Strip XML-tagged completion signals with matching open/close tag names.
    const escapedSignal = escapeRegExp(until);
    result = result.replace(
      new RegExp(`<([a-zA-Z][\\w-]*)[^>]*>\\s*${escapedSignal}\\s*</\\1>`, 'gi'),
      ''
    );
  }
  return result.trim();
}

/**
 * Determine whether a script string is "inline" code or a named script reference.
 * A named script is a simple identifier (no newlines, no whitespace, no shell metacharacters).
 * Used by both the DAG executor (runtime dispatch) and the validator (resource checks).
 */
export function isInlineScript(script: string): boolean {
  return script.includes('\n') || /[;(){}&|<>$`"' ]/.test(script);
}

/** A phase of `executeWorkflow` either hands its value on or ends the execution with a result. */
export type RunPhase<T> =
  | { stopped: false; value: T }
  | { stopped: true; result: WorkflowExecutionResult };
