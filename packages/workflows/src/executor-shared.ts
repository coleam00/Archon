/**
 * Retry classification, subprocess failure formatting and completion-signal detection
 * shared by the executors.
 */
import { existsSync } from 'node:fs';
import { rateLimitBackoffUntil } from '@archon/paths/rate-limit-backoff';
import type { ExecNode, DagNode, NodeOutput, WorkflowExecutionResult } from './schemas';
import type { ProviderFailure } from '@archon/provider-contract';
import { providerLimitClassSchema, type WaitLimitRecord } from './schemas/wait-limit';
import type {
  ExecutionBinding,
  ExecutionOutput,
  NodeExecutionMetadata,
  NodeFailureKind,
} from './schemas/node-execution';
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
 * When a run paused by a rate limit that outlasted its retries tries again, in epoch ms:
 * the provider's reported reset while it is still ahead, otherwise a jittered backoff so
 * runs limited together do not wake in lockstep. A seconds-scale `retryAfterMs` hint is
 * deliberately not a deadline here: it would wake the run straight into another full retry
 * cycle.
 */
export function rateLimitResumeAt(failure: ProviderFailure, now: number): number {
  const reportedReset = failure.resetAt === undefined ? Number.NaN : Date.parse(failure.resetAt);
  if (reportedReset > now) return reportedReset;
  return rateLimitBackoffUntil(now);
}

/** A provider failure the provider-limit wait can pause a run on: a rate or usage limit. */
export type ProviderLimitFailure = ProviderFailure & { class: WaitLimitRecord['limit_class'] };

export function isProviderLimit(
  failure: ProviderFailure | undefined
): failure is ProviderLimitFailure {
  return providerLimitClassSchema.safeParse(failure?.class).success;
}

/**
 * When the provider-limit wait would try a failed limit again, in epoch ms: a rate limit's
 * {@link rateLimitResumeAt}, a usage limit's reported reset. Undefined for a usage limit
 * without a reported reset, which the run cannot wait on.
 */
export function providerLimitResumeAt(
  failure: ProviderLimitFailure,
  now: number
): number | undefined {
  if (failure.class === 'rate_limited') return rateLimitResumeAt(failure, now);
  return failure.resetAt === undefined ? undefined : Date.parse(failure.resetAt);
}

/**
 * Aggregates forward the original failure object. Share this resolver across one execution
 * pass so each selected deadline survives enclosing aggregates and the final wait.
 */
export function createProviderLimitDeadlineResolver(): (
  failure: ProviderLimitFailure,
  now: number
) => number | undefined {
  const deadlines = new WeakMap<ProviderLimitFailure, number>();
  return (failure, now) => {
    const cached = deadlines.get(failure);
    if (cached !== undefined) return cached;
    const deadline = providerLimitResumeAt(failure, now);
    if (deadline !== undefined) deadlines.set(failure, deadline);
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

type FailedLifecycle = Extract<NodeExecutionMetadata['lifecycle'], { status: 'failed' }>;

/** The provider that reported a failure and the credential it spent. */
export type FailureSource = Pick<FailedLifecycle, 'failureProvider' | 'failureCredential'>;

/** A provider failure together with its source, as an aggregate node records them. */
export type ForwardedFailure = Pick<FailedLifecycle, 'providerFailure'> & FailureSource;

/**
 * Whose failure a failed node's record holds: the source it forwarded, else the one it was
 * bound to. The pair is read from one place, so a credential never names another provider's.
 */
export function failureSource(
  forwarded: FailureSource,
  binding: Pick<ExecutionBinding, 'provider' | 'credential'>
): FailureSource {
  return forwarded.failureProvider !== undefined
    ? {
        failureProvider: forwarded.failureProvider,
        failureCredential: forwarded.failureCredential,
      }
    : { failureProvider: binding.provider, failureCredential: binding.credential };
}

/** The provider failure a failed node's output holds, with its source; empty when it holds none. */
export function forwardedFailure(
  output: Extract<NodeOutput, { state: 'failed' }>
): ForwardedFailure {
  const { providerFailure, execution } = output;
  if (providerFailure === undefined) return {};
  const lifecycle = execution?.lifecycle;
  return {
    providerFailure,
    ...failureSource(lifecycle?.status === 'failed' ? lifecycle : {}, execution?.binding ?? {}),
  };
}

/**
 * The typed provider failure an aggregate node (a loop group, a composed fan-out instance, the
 * fan-out itself) reports for its failed descendants, with the provider and credential that
 * reported it; the provider-limit wait reads only the aggregate's. Callers pass the
 * {@link rootFailures} of a scope, or the fan-out's sibling instances. A lone failure is the
 * aggregate's, unchanged. Several are reported only when every one is a provider limit, so the
 * wait never pauses a run beside an unrelated root failure that each continuation would
 * repeat. Among limits, a usage limit without a reported reset wins because the run cannot
 * wait on it; otherwise the latest deadline wins. The pass-owned resolver preserves that
 * sample for enclosing aggregates and the final wait.
 */
export function aggregateProviderFailure(
  failures: readonly ForwardedFailure[],
  now: number,
  providerLimitDeadline: ReturnType<typeof createProviderLimitDeadlineResolver>
): ForwardedFailure {
  if (failures.length <= 1) return failures[0] ?? {};
  const limits: { failure: ForwardedFailure; resumeAt: number | undefined }[] = [];
  for (const failure of failures) {
    if (!isProviderLimit(failure.providerFailure)) return {};
    limits.push({ failure, resumeAt: providerLimitDeadline(failure.providerFailure, now) });
  }
  const unwaitable = limits.find(limit => limit.resumeAt === undefined);
  if (unwaitable !== undefined) return unwaitable.failure;
  return limits.reduce((latest, limit) =>
    (limit.resumeAt ?? 0) > (latest.resumeAt ?? 0) ? limit : latest
  ).failure;
}

export function effectiveRetryMaxRetries(
  configuredMaxRetries: number,
  retryClass: RetryClass,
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
  // An agent gets one by default, and `max_attempts` under `on_error: schema_unmet` or `all`.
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
 * object, to prevent the logger's error serializer from emitting three copies
 * of the script body (`err.message`, `err.stack`, `err.cmd`).
 *
 * `command` is the executable the caller spawned; pass it only when it is what ran.
 * Naming it shows which binary ran when an interpreter dies at startup without output
 * (a Git Bash that exits silently). It is never argv, so no script body or credentials
 * reach the message.
 */
export function formatSubprocessFailure(
  err: Partial<
    Pick<
      RawSubprocessRejection,
      | 'message'
      | 'stderr'
      | 'stdout'
      | 'code'
      | 'signal'
      | 'killed'
      | 'commandFailed'
      | 'outputLimit'
    >
  >,
  label: string,
  command?: string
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
        : err.signal
          ? ` [signal ${err.signal}]`
          : '';

  const exitCode = typeof err.code === 'number' ? err.code : undefined;
  return {
    userMessage: `${label} failed${codeSuffix}${command ? ` running '${command}'` : ''}: ${truncated}`,
    logFields: {
      ...(command ? { command } : {}),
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
export interface SubprocessFailure {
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
 * Name the completion channels a loop declared, for the max-iterations failure
 * message (#2563).
 *
 * Both loop variants read this so they can never describe the same loop
 * differently — the divergence between them is exactly what #2563 asked to fix.
 *
 * The schema guarantees at least one channel, so the empty case is unreachable;
 * it is handled rather than asserted because this is only an error message.
 */
export function describeUnmetCompletion(control: {
  until_bash?: string;
  until_field?: string;
}): string {
  const channels: string[] = [];
  if (control.until_bash) channels.push("a passing 'until_bash' check");
  if (control.until_field) channels.push(`'${control.until_field}' ever being true`);
  if (channels.length === 0) return 'without a completion channel';
  return `without ${channels.join(' or ')}`;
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
  { stopped: false; value: T } | { stopped: true; result: WorkflowExecutionResult };
