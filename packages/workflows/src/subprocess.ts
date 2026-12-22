import type { ChildProcess, ExecFileException } from 'node:child_process';
import { type OwnedTree, spawnOwnedTree } from '@archon/paths/owned-tree';
import { confirmProcessGroupsGone } from '@archon/paths/plugin-process';
import { DetachedNodeProcesses, type PreparedNodeTermination } from './detached-node-processes';
import { retainStreamTail } from './executor-shared';
import type { ExecutionContext } from '@archon/provider-contract';
import { dockerExecPrefix } from '@archon/provider-contract';
import { execFileAsync } from '@archon/git';
import {
  collectCredentialValues,
  redactCredentialValues,
} from '@archon/paths/credential-redaction';
import { logExecOutput } from './logger';
import { GIT_CREDENTIAL_ENV_KEY } from './run-git-credential-binding';

export { retainStreamTail } from './executor-shared';

/**
 * Reduce a host-resolved command to the name the container image exposes on
 * PATH: strip any directory (a host absolute path like the Windows Git-Bash
 * `bash.exe` doesn't exist in the Linux runner) and a trailing `.exe`. `bash`,
 * `bun`, and `uv` all live on the runner image's PATH.
 */
export function containerCommandName(cmd: string): string {
  const base = cmd.replace(/\\/g, '/').split('/').pop() ?? cmd;
  return base.replace(/\.exe$/i, '');
}

/**
 * Build the `docker exec` argv for a deterministic subprocess (bash/script) in a
 * container. Env is delivered ONLY via `-e` flags (never merged with the docker
 * CLI's own env / host process.env — the isolation invariant); the command name
 * is normalized to the in-container binary. Exported for the env-isolation
 * enforcement test.
 */
export function buildSubprocessDockerArgs(
  execContext: Extract<ExecutionContext, { kind: 'container' }>,
  cmd: string,
  args: string[],
  options: { cwd: string; env: NodeJS.ProcessEnv; input?: string }
): string[] {
  return [
    ...dockerExecPrefix(execContext, {
      interactive: options.input !== undefined,
      cwd: options.cwd,
      env: options.env,
    }),
    containerCommandName(cmd),
    ...args,
  ];
}

/** Subprocess failure evidence, including execFile timeout and exit fields. */
export type RawSubprocessRejection = Omit<ExecFileException, 'signal'> & {
  spawnargs?: string[];
  /** Original message contained argv; redaction may change its identifying prefix. */
  commandFailed?: true;
  /** The owned group deadline expired, independent of the eventual exit code. */
  timedOut?: boolean;
  /**
   * An owned process tree could not be confirmed stopped. That is a failure,
   * never a timeout `on_timeout: skip` could pass over while the tree may still run.
   */
  treeSurvived?: true;
  /** The node's run stopped and its tree was ended for it; never a timeout. */
  cancelled?: true;
  /** Spawn's close event includes null when the command exited without a signal. */
  signal?: string | null;
  /**
   * The node's output passed its limit; the kept stream is cut short and must not be read
   * as complete. `stream` and `receivedBytes` are known only on the owned-group path:
   * execFile does not say which stream overflowed.
   */
  outputLimit?: OutputLimit;
};

interface OutputLimit {
  limitBytes: number;
  stream?: 'stdout' | 'stderr';
  receivedBytes?: number;
}

/**
 * The most a node subprocess may write to each of stdout and stderr. It bounds memory:
 * the whole of stdout is held as the node's value. Applies to every execution path.
 */
export const NODE_OUTPUT_MAX_BYTES = 64 * 1024 * 1024;

/** The operator-facing text of an output-limit failure; it quotes none of the output. */
function describeOutputLimit({ limitBytes, stream, receivedBytes }: OutputLimit): string {
  const limit = `${stream ?? 'output'} passed the node output limit of ${String(limitBytes)} bytes (${String(limitBytes / (1024 * 1024))} MiB)`;
  return receivedBytes === undefined
    ? `${limit}; more than ${String(limitBytes)} bytes were written`
    : `${limit}; ${String(receivedBytes)} bytes were received before it was stopped`;
}

/**
 * The errno of a host command that could not be spawned. In a container the spawned
 * binary is `docker`, so its spawn errno says nothing about the node's own command.
 */
export function hostSpawnFailure(
  execContext: ExecutionContext,
  error: RawSubprocessRejection
): 'ENOENT' | 'EACCES' | 'ENOTDIR' | undefined {
  if (execContext.kind !== 'host') return undefined;
  const { code } = error;
  return code === 'ENOENT' || code === 'EACCES' || code === 'ENOTDIR' ? code : undefined;
}

export function isSubprocessTimeout(error: RawSubprocessRejection): boolean {
  if (error.treeSurvived || error.cancelled) return false;
  return error.timedOut === true || (error.killed === true && error.code === null);
}

/**
 * Scrub credentials from every subprocess rejection field that can carry
 * subprocess text. The exact values come from the engine's injected-credential
 * provenance plus secret-named project env entries, so provider credentials are
 * removed even when the failed process echoes them without their env key.
 *
 * Mutates in place rather than returning a fresh Error: callers classify the
 * rejection by reading `timedOut`/`killed` and `code` (ENOENT/EACCES) off
 * the original object, and a replacement would silently drop those and turn every
 * timeout into a generic failure.
 *
 * `cmd` and `spawnargs` are not redundant with `message`. They can be the only
 * carriers when the rejection is not a non-zero exit: an output-limit overflow
 * rejects with a `message` that names the limit — no argv at all — so the
 * credentials survive solely in `cmd`. Pino serializes every enumerable `err`
 * property, so an unredacted `cmd` writes the token to the detached-run log even
 * when `message` is already clean.
 */
export function redactSubprocessError(
  e: RawSubprocessRejection,
  credentialValues: readonly string[]
): RawSubprocessRejection {
  if (e.message.trim().startsWith('Command failed:')) e.commandFailed = true;
  e.message = redactCredentialValues(e.message, credentialValues);
  if (e.stack) e.stack = redactCredentialValues(e.stack, credentialValues);
  if (typeof e.stdout === 'string') {
    e.stdout = redactCredentialValues(e.stdout, credentialValues);
  }
  if (typeof e.stderr === 'string') {
    e.stderr = redactCredentialValues(e.stderr, credentialValues);
  }
  if (typeof e.cmd === 'string') e.cmd = redactCredentialValues(e.cmd, credentialValues);
  if (Array.isArray(e.spawnargs)) {
    e.spawnargs = e.spawnargs.map(arg => redactCredentialValues(arg, credentialValues));
  }
  return e;
}

interface SharedNodeProcessRecorder {
  mode: 'shared';
  roots: Set<OwnedTree>;
  ended: boolean;
}
type NodeProcessRecorder = SharedNodeProcessRecorder | DetachedNodeProcesses;
let nodeProcessRecorder: NodeProcessRecorder | undefined;

interface RecordedNodeTrees {
  end(): Promise<void>;
  release(): void;
}

/**
 * Record every host node subprocess tree this process starts, so its trees can be ended.
 * On POSIX each tree is an owned tree (`spawnOwnedTree`): its keeper holds the group, so
 * the tree can be ended even after its root exited, and ends it when this process dies.
 * On Windows the tree is read from the process table while the root runs, its members
 * pinned by PID and creation time.
 *
 * Process-scoped on purpose, because process-group membership belongs to the owning
 * process. Two owners turn this on:
 * - A foreground CLI owner, which drives exactly one run and holds the process-wide
 *   signal handlers for it, ends every tree through `end()` on interrupt, so a resume does
 *   not overlap the interrupted attempt (#3552).
 * - `archon serve` ends one run's trees through each node's `abortSignal` when that run
 *   stops, and never calls `end()`.
 *
 * Detached POSIX owners also stop their trees when a controller prepares the run's stop.
 *
 * `end()` refuses every later node subprocess, so a sibling or retry the executor
 * starts while the owner exits never runs.
 */
export function recordNodeProcessTrees(options: { mode: 'detached-posix' }): RecordedNodeTrees & {
  prepareTermination(): PreparedNodeTermination;
};
export function recordNodeProcessTrees(): RecordedNodeTrees;
export function recordNodeProcessTrees(options?: { mode: 'detached-posix' }): RecordedNodeTrees & {
  prepareTermination?: () => PreparedNodeTermination;
} {
  if (options) {
    const recorder = new DetachedNodeProcesses();
    nodeProcessRecorder = recorder;
    return {
      end: () => recorder.end(),
      prepareTermination: () => recorder.prepareTermination(),
      release: () => {
        if (nodeProcessRecorder === recorder) nodeProcessRecorder = undefined;
      },
    };
  }
  const recorder: SharedNodeProcessRecorder = { mode: 'shared', roots: new Set(), ended: false };
  nodeProcessRecorder = recorder;
  return {
    end: async () => {
      recorder.ended = true;
      const failed: string[] = [];
      const kept = [...runTrees.values()].flatMap(entries =>
        entries.flatMap(entry => (entry.tree ? [entry.tree] : []))
      );
      runTrees.clear();
      await Promise.all(
        [...new Set([...recorder.roots, ...kept])].map(async tree => {
          const pid = String(tree.child.pid);
          try {
            if (!(await tree.stop('SIGKILL')))
              failed.push(
                `${pid} (root exited before output closed; descendants may still be running)`
              );
          } catch (error) {
            failed.push(`${pid} (${error instanceof Error ? error.message : String(error)})`);
          }
        })
      );
      if (failed.length > 0) {
        throw new Error(`could not end node process trees: ${failed.join(', ')}`);
      }
    },
    release: () => {
      if (nodeProcessRecorder === recorder) nodeProcessRecorder = undefined;
    },
  };
}

function recordNodeProcess(tree: OwnedTree, recorder: NodeProcessRecorder | undefined): void {
  if (!recorder || tree.child.pid === undefined) return;
  if (recorder.mode === 'detached-posix') {
    recorder.record(tree);
    return;
  }
  recorder.roots.add(tree);
  tree.child.once('close', () => recorder.roots.delete(tree));
}

interface SubprocessRetention {
  logDir: string;
  workflowRunId: string;
  /**
   * Transcript step id. Loop probes use `<node>-iteration-<i>`, matching the loop's own
   * transcript rows.
   *
   * A node body uses the bare `node.id`, NOT the namespaced `stepName` the persisted
   * events carry. That is a deliberate trade: it keeps this row correlated with the
   * `node_start`/`node_complete` rows beside it, which have always used the bare id, at
   * the cost of collapsing fan-out instances and loop_group body iterations of one node
   * onto the same `step` — those are then told apart by row order.
   */
  nodeId: string;
  label: string;
}

type SubprocessOptions = {
  cwd: string;
  /** Absent means no deadline: the subprocess runs until it exits. */
  timeout?: number;
  /**
   * A host node body: its deadline ends the node's whole tree before the timeout is
   * reported. On POSIX that needs the node's own process group, which only a recording
   * owner gives it. Detached POSIX CLI owners also record command groups and kill and
   * confirm the disappearance of every group member before reporting the timeout; only a
   * root ignoring SIGTERM past one second, or a group that cannot be confirmed empty, turns
   * the timeout into a cleanup failure. Without a recorder, the deadline ends only the root.
   */
  endTreeOnTimeout?: true;
  /**
   * Its run stopped: end the node's whole tree with SIGKILL. Honored only for a recorded
   * host node. Unrecorded processes remain in their owner's group; a container node's
   * command is not ended.
   */
  abortSignal?: AbortSignal;
  env: NodeJS.ProcessEnv;
  protectedEnvKeys?: readonly string[];
  protectedCredentialValues?: readonly string[];
  /** Per-stream limit; absent means {@link NODE_OUTPUT_MAX_BYTES}. Only tests set it. */
  outputLimitBytes?: number;
  retention: SubprocessRetention | { standalone: true };
} & (
  | {
      /** Host setup: the command reads no stdin. */
      ownProcessGroup?: true;
      input?: never;
    }
  | { ownProcessGroup?: never; input?: string }
);

/**
 * Run a deterministic subprocess (bash/script node body, loop `until_bash`) under
 * the given execution context.
 *
 * `options.env` is the ARCHON-MANAGED env only (node vars + codebase env + creds)
 * — NEVER pre-merged with `process.env`. The host path layers it over the
 * (already-cleaned) host `process.env` without the host's own Archon git credential
 * ({@link hostSubprocessEnv}). The container
 * path delivers ONLY that managed env via `docker exec -e` (host `process.env`
 * never crosses the boundary — the isolation invariant) and runs the command
 * in-container at the same absolute cwd, so `bash:`/`script:` nodes have no
 * host-escape hole.
 */
export async function runSubprocess(
  execContext: ExecutionContext,
  cmd: string,
  args: string[],
  options: SubprocessOptions
): Promise<{ stdout: string; stderr: string; credentialValues: readonly string[] }> {
  if (execContext.kind === 'host' && nodeProcessRecorder?.mode === 'detached-posix') {
    assertRecorderActive(nodeProcessRecorder);
  }
  if (options.ownProcessGroup && execContext.kind === 'container') {
    throw new Error('Owned subprocess groups require host execution');
  }
  const subprocessEnv =
    execContext.kind === 'container' ? options.env : hostSubprocessEnv(options.env);
  // Both outcomes redact against the same values, so the credential set is resolved
  // once here rather than separately per path — a success path that redacted less than
  // the failure path would be the security hole, not a style difference.
  const credentialValues = subprocessCredentialValues(execContext, options);
  const retention = options.retention;
  const outputLimitBytes = options.outputLimitBytes ?? NODE_OUTPUT_MAX_BYTES;
  // Container env is delivered in argv, while either execution mode can echo a
  // credential in output. Sanitize at the shared boundaries below so every downstream
  // reader — the rejection's consumers and the retained evidence alike — sees the same
  // safe text.
  try {
    const result =
      execContext.kind === 'container'
        ? await execFileAsync(
            'docker',
            buildSubprocessDockerArgs(execContext, cmd, args, {
              cwd: options.cwd,
              env: options.env,
              input: options.input,
            }),
            { timeout: options.timeout, input: options.input, maxBuffer: outputLimitBytes }
          )
        : await execHostSubprocess(cmd, args, options, subprocessEnv, outputLimitBytes);

    result.stderr = redactCredentialValues(result.stderr, credentialValues);
    // Retention is the EVIDENCE copy, taken from a redacted-then-capped copy of the
    // streams. The caller's `stdout` remains the node's full-fidelity value channel
    // (#2726), while `stderr` shares the exact redacted copy used for retention because
    // callers broadcast it to the operator.
    if (!('standalone' in retention))
      await logExecOutput(
        retention.logDir,
        retention.workflowRunId,
        retention.nodeId,
        retention.label,
        {
          stdoutTail: retainStreamTail(redactCredentialValues(result.stdout, credentialValues)),
          stderrTail: retainStreamTail(result.stderr),
          exitCode: 0,
        }
      );
    // `credentialValues` rides along so a caller that quotes stdout back (a contract
    // failure's preview) redacts against exactly this set rather than resolving its own.
    return { ...result, credentialValues };
  } catch (err) {
    const raw = err as RawSubprocessRejection;
    // execFile's overflow message names neither the limit nor the node; the owned group
    // already set `outputLimit`. Branch on the code, never on Node's message text.
    if (raw.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' && !raw.outputLimit) {
      raw.outputLimit = { limitBytes: outputLimitBytes };
      raw.message = describeOutputLimit(raw.outputLimit);
    }
    const rejection = redactSubprocessError(raw, credentialValues);
    // `redactSubprocessError` already scrubbed these fields in place, so retention reads
    // the same safe values every other failure consumer sees.
    if (!('standalone' in retention))
      await logExecOutput(
        retention.logDir,
        retention.workflowRunId,
        retention.nodeId,
        retention.label,
        {
          stdoutTail: retainStreamTail(rejection.stdout),
          stderrTail: retainStreamTail(rejection.stderr),
          // A timeout kill reports `code: null` and names the signal instead. An
          // `until_bash` probe has no sibling `node_error` row to say so, and a probe that
          // was killed is exactly the case a reader needs distinguished from one that
          // simply answered "not yet".
          exitCode: rejection.code ?? rejection.signal ?? 'unknown',
        }
      );
    throw rejection;
  }
}

/**
 * A host subprocess's env: the host `process.env` under the managed env. The host's own
 * Archon git credential (the engine's, which reaches any repository the App does) never
 * crosses: workflow code holds only the credential its managed env delivers, the run's
 * (`layerRunCredentials`), or none, as worktree setup has none before the run binds one.
 * Empty, not deleted, so a Bun child's `.env` loading cannot restore it. This only strips the
 * credential; whether Archon's git helper stops git comes from the chain that registered it.
 */
function hostSubprocessEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return { ...process.env, [GIT_CREDENTIAL_ENV_KEY]: '', ...env };
}

/**
 * The credential values a subprocess started with these options can see, and so the
 * values {@link runSubprocess} redacts. Exported for a caller that records something
 * about the call when no subprocess ran: a tool call refused for its input.
 */
export function subprocessCredentialValues(
  execContext: ExecutionContext,
  options: Pick<SubprocessOptions, 'env' | 'protectedEnvKeys' | 'protectedCredentialValues'>
): string[] {
  return collectCredentialValues(
    execContext.kind === 'container' ? options.env : hostSubprocessEnv(options.env),
    options.protectedEnvKeys,
    options.protectedCredentialValues
  );
}

function execHostSubprocess(
  cmd: string,
  args: string[],
  options: SubprocessOptions,
  env: NodeJS.ProcessEnv,
  outputLimitBytes: number
): Promise<{ stdout: string; stderr: string }> {
  const shared = { cwd: options.cwd, timeout: options.timeout, env, maxBuffer: outputLimitBytes };
  if (options.ownProcessGroup) return execOwnedProcessGroup(cmd, args, shared);
  const { retention } = options;
  const recorded =
    nodeProcessRecorder && (nodeProcessRecorder.mode === 'shared' || options.endTreeOnTimeout);
  const windowsBody = options.endTreeOnTimeout && process.platform === 'win32';
  // A run's node always gets its own tree, recorder or not: what it leaves running is the
  // run's, and the run ends it and confirms it gone (`endRunProcessTrees`).
  const runNode = !('standalone' in retention);
  if (recorded || windowsBody || runNode) {
    return execOwnedProcessGroup(cmd, args, {
      ...shared,
      input: options.input,
      node: {
        recorder: nodeProcessRecorder,
        endTreeOnTimeout: options.endTreeOnTimeout === true,
        abortSignal: options.abortSignal,
        ...('standalone' in retention
          ? {}
          : { run: { runId: retention.workflowRunId, nodeId: retention.nodeId } }),
      },
    });
  }
  return execFileAsync(cmd, args, { ...shared, input: options.input });
}

/**
 * Node mode keeps execFile's background-job and deadline semantics, while making
 * recorded trees endable.
 */
interface NodeProcessOptions {
  recorder: NodeProcessRecorder | undefined;
  endTreeOnTimeout: boolean;
  abortSignal?: AbortSignal;
  /** The run and node it runs for: what the node leaves running is the run's to end. */
  run?: { runId: string; nodeId: string };
}

function assertRecorderActive(recorder: NodeProcessRecorder | undefined): void {
  if (recorder?.ended || (recorder?.mode === 'detached-posix' && recorder.held)) {
    throw new Error('The run owner is terminating; node subprocess not started');
  }
}

type OwnedProcessGroupOptions = {
  cwd: string;
  timeout?: number;
  env: NodeJS.ProcessEnv;
  /** As execFile's: the most each stream may write before the group is ended. */
  maxBuffer: number;
  input?: string;
  node?: NodeProcessOptions;
};

/** One spawned group, and the evidence its handlers record until it settles. */
interface OwnedGroup {
  readonly cmd: string;
  readonly args: string[];
  readonly timeout: number | undefined;
  readonly tree: OwnedTree;
  readonly child: ChildProcess;
  readonly node: NodeProcessOptions | undefined;
  readonly recorder: NodeProcessRecorder | undefined;
  readonly posix: boolean;
  /**
   * A POSIX command that is not a node body: its leftovers end with it. A node body's
   * leftovers keep today's semantics: the node waits for its output to close, and only
   * the owner's end, an abort or a deadline stops them.
   */
  readonly endsWithCommand: boolean;
  /** What a deadline sends: SIGTERM to a node body or a payload reader, SIGKILL to setup. */
  readonly deadlineSignal: 'SIGTERM' | 'SIGKILL';
  readonly maxBuffer: number;
  /** Chunks kept so far, joined once at settle; never more than the limit in total. */
  stdout: StreamOutput;
  stderr: StreamOutput;
  failure?: RawSubprocessRejection;
  inputError?: Error;
  timedOut: boolean;
  cancelled: boolean;
  exited: boolean;
  /** A SIGKILL stop ended the tree: the keeper found nothing left, and owns it no more. */
  killed: boolean;
  timer?: ReturnType<typeof setTimeout>;
  termination?: Promise<void>;
  terminationError?: Error;
}

interface StreamOutput {
  chunks: Buffer[];
  /** Bytes the stream delivered, including any past the limit that were not kept. */
  received: number;
}

export async function execOwnedProcessGroup(
  cmd: string,
  args: string[],
  options: OwnedProcessGroupOptions
): Promise<{ stdout: string; stderr: string }> {
  assertRecorderActive(options.node?.recorder);
  const group = spawnOwnedGroup(cmd, args, options);
  recordNodeProcess(group.tree, group.recorder);
  armTimeout(group);
  const disarmAbort = armAbort(group);
  watchChild(group, options.input);
  const closed = await waitForClose(group.child);
  clearTimeout(group.timer);
  disarmAbort();
  await releaseGroup(group);
  return settleOwnedGroup(group, closed);
}

function spawnOwnedGroup(
  cmd: string,
  args: string[],
  options: OwnedProcessGroupOptions
): OwnedGroup {
  const { node } = options;
  const posix = process.platform !== 'win32';
  const tree = spawnOwnedTree(cmd, args, {
    cwd: options.cwd,
    env: options.env,
    stdio: [node || options.input !== undefined ? 'pipe' : 'ignore', 'pipe', 'pipe'],
  });
  return {
    cmd,
    args,
    timeout: options.timeout,
    tree,
    child: tree.child,
    node,
    recorder: node?.recorder,
    posix,
    endsWithCommand: posix && !node,
    deadlineSignal: node || options.input !== undefined ? 'SIGTERM' : 'SIGKILL',
    maxBuffer: options.maxBuffer,
    stdout: { chunks: [], received: 0 },
    stderr: { chunks: [], received: 0 },
    timedOut: false,
    cancelled: false,
    exited: false,
    killed: false,
  };
}

/** `group.tree.stop`, noting a SIGKILL stop that ended the tree (`OwnedGroup.killed`). */
async function stopTree(group: OwnedGroup, signal: 'SIGTERM' | 'SIGKILL'): Promise<boolean> {
  const stopped = await group.tree.stop(signal);
  if (stopped && signal === 'SIGKILL') group.killed = true;
  return stopped;
}

/** How long a detached owner's SIGTERM deadline waits for the root before SIGKILL. */
const TERM_GRACE_MS = 1000;

/**
 * A detached owner must leave nothing running behind a deadline. The root gets one grace
 * after SIGTERM; then every other member of its group is killed and confirmed gone. Only a
 * root still running past its grace, or a group the keeper cannot confirm empty, rejects,
 * which reports a surviving tree.
 */
async function escalateAfterGrace(group: OwnedGroup): Promise<void> {
  if (!group.exited) {
    const exited = new Promise<boolean>(resolve => group.child.once('exit', () => resolve(true)));
    const graceOver = new Promise<boolean>(resolve =>
      setTimeout(() => resolve(false), TERM_GRACE_MS).unref()
    );
    if (!(await Promise.race([exited, graceOver]))) {
      await stopTree(group, 'SIGKILL');
      throw new Error(
        `process group ${String(group.child.pid)} still ran ${TERM_GRACE_MS} ms after SIGTERM`
      );
    }
  }
  // A descendant that ignored SIGTERM, or started after the keeper's TERM listing, ends here.
  await stopTree(group, 'SIGKILL');
}

function endTree(group: OwnedGroup, signal: 'SIGTERM' | 'SIGKILL'): void {
  const detachedTerm = signal === 'SIGTERM' && group.recorder?.mode === 'detached-posix';
  const stopping = stopTree(group, signal);
  group.termination = (
    detachedTerm ? stopping.then(() => escalateAfterGrace(group)) : stopping
  ).then(
    () => undefined,
    (error: unknown) => {
      group.terminationError = error instanceof Error ? error : new Error(String(error));
      // `close` waits for the root, so a root left running would hang the caller. SIGKILL,
      // because a root that ignores SIGTERM would otherwise outlive the deadline.
      if (!group.exited) group.child.kill('SIGKILL');
    }
  );
}

function stopGroup(group: OwnedGroup, whole: boolean): void {
  if (group.termination) return;
  if (!whole) {
    if (!group.exited) group.child.kill('SIGTERM');
    return;
  }
  // On POSIX the keeper holds the group, so a tree is endable after its root exited.
  if (group.exited && !group.posix) return;
  endTree(group, group.deadlineSignal);
}

function closeOutput(group: OwnedGroup): void {
  const { child, recorder } = group;
  const destroy = (): void => {
    child.stdout?.destroy();
    child.stderr?.destroy();
  };
  if (recorder?.mode === 'detached-posix') {
    void Promise.resolve(group.termination)
      .then(() => recorder.waitForOutput(child))
      .then(destroy);
  } else destroy();
}

function armTimeout(group: OwnedGroup): void {
  if (group.timeout === undefined) return;
  group.timer = setTimeout(() => {
    group.timedOut = true;
    stopGroup(group, !group.node || group.node.endTreeOnTimeout);
    closeOutput(group);
  }, group.timeout);
}

function armAbort(group: OwnedGroup): () => void {
  const abortSignal = group.recorder ? group.node?.abortSignal : undefined;
  if (!abortSignal) return () => undefined;
  const abort = (): void => {
    group.cancelled = true;
    clearTimeout(group.timer);
    if (!group.termination && (group.posix || !group.exited)) endTree(group, 'SIGKILL');
    closeOutput(group);
  };
  if (abortSignal.aborted) abort();
  else abortSignal.addEventListener('abort', abort, { once: true });
  return () => {
    abortSignal.removeEventListener('abort', abort);
  };
}

function collectOutput(group: OwnedGroup, stream: 'stdout' | 'stderr', chunk: Buffer): void {
  const output = group[stream];
  const limit = group.maxBuffer;
  const kept = Math.min(output.received, limit);
  if (kept < limit) output.chunks.push(chunk.subarray(0, limit - kept));
  output.received += chunk.length;
  if (output.received <= limit || group.failure) return;
  const outputLimit = { limitBytes: limit, stream, receivedBytes: output.received };
  // The code stays execFile's, so every reader classifies both paths alike.
  group.failure = Object.assign(new Error(describeOutputLimit(outputLimit)), {
    code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER',
    outputLimit,
  });
  clearTimeout(group.timer);
  stopGroup(group, !group.node || group.recorder?.mode === 'detached-posix');
  closeOutput(group);
}

function watchChild(group: OwnedGroup, input: string | undefined): void {
  const { child } = group;
  child.stdout?.on('data', (chunk: Buffer) => collectOutput(group, 'stdout', chunk));
  child.stderr?.on('data', (chunk: Buffer) => collectOutput(group, 'stderr', chunk));
  child.once('error', error => {
    group.failure = error;
  });
  child.once('exit', () => {
    group.exited = true;
    child.stdin?.destroy();
    // A setup command's leftovers end with it, so its output can close.
    if (group.endsWithCommand && !group.termination) endTree(group, 'SIGKILL');
  });
  if (input !== undefined) {
    child.stdin?.on('error', error => {
      group.inputError = error;
    });
    child.stdin?.end(input, 'utf8');
  }
}

function waitForClose(
  child: ChildProcess
): Promise<{ code: number | null; signal: string | null }> {
  return new Promise(resolve => {
    child.once('close', (code, signal) => resolve({ code, signal }));
  });
}

/**
 * Waits until nothing of the group can still run or write, recording a tree that survived. A
 * run's node hands what it left running to its run (`keepForRun`); any other command's
 * leftovers that did not hold its output keep running, as with execFile.
 */
async function releaseGroup(group: OwnedGroup): Promise<void> {
  const { child, recorder } = group;
  child.stdin?.destroy();
  await group.termination;
  if (recorder?.mode === 'detached-posix') await recorder.waitForRelease();
  const run = group.node?.run;
  const kept = run === undefined ? 'none' : await keepForRun(group, run);
  // A detached owner's stop reaches a tree the run still owns (`prepareTermination`).
  if (recorder?.mode === 'detached-posix' && kept !== 'tree') recorder.forget(group.tree);
  if (kept === 'none') group.tree.release();
}

/** What a run's node left for the run to end: a tree still owned, or a stop that already failed. */
interface RunTreeEntry {
  nodeId: string;
  pgid: number;
  /** Still owned, with members left running; the run's end stops it. */
  tree?: OwnedTree;
  /** Why the tree was already known not to be gone. */
  unconfirmed?: string;
}

/** Per run id, the trees its nodes left in this process (`endRunProcessTrees`). */
const runTrees = new Map<string, RunTreeEntry[]>();

/**
 * Whether the run keeps the node's tree: one a stop could not end, or one its keeper lists
 * members of, or cannot list. A tree with nothing left is released, so a long run does not
 * keep a keeper per node. On Windows a tree whose root exited cannot be listed or reached any
 * more, so the run keeps it and its end reports it unconfirmed.
 */
async function keepForRun(
  group: OwnedGroup,
  run: { runId: string; nodeId: string }
): Promise<'none' | 'tree' | 'unconfirmed'> {
  const pgid = group.child.pid;
  if (pgid === undefined || group.killed) return 'none';
  const keep = <K extends 'tree' | 'unconfirmed'>(
    kept: K,
    entry: Omit<RunTreeEntry, 'nodeId' | 'pgid'>
  ): K => {
    const entries = runTrees.get(run.runId) ?? [];
    entries.push({ nodeId: run.nodeId, pgid, ...entry });
    runTrees.set(run.runId, entries);
    return kept;
  };
  if (group.terminationError)
    return keep('unconfirmed', { unconfirmed: group.terminationError.message });
  if (!group.posix) return keep('tree', { tree: group.tree });
  try {
    if ((await group.tree.members()).length === 0) return 'none';
  } catch {
    // A tree its keeper cannot list proves nothing: the run's end stops it or reports it.
  }
  return keep('tree', { tree: group.tree });
}

/** How long the run's end waits for a stopped tree's process group to leave the listing. */
const RUN_TREE_CONFIRM_MS = 5000;

/**
 * End every tree the nodes of run `runId` left running in this process, and confirm them gone:
 * SIGKILL each through its keeper, then wait for its process group to leave the process listing
 * (`confirmProcessGroupsGone`, as a detached node's deadline does). Returns what could not be
 * confirmed gone, one line per tree, naming its process group and node; empty when everything
 * the run started is gone. The executor calls it before the run's terminal or paused write, and
 * a run hold fences what it returns (`withRunProcessTreeEnd`).
 */
export async function endRunProcessTrees(runId: string): Promise<string[]> {
  const entries = runTrees.get(runId) ?? [];
  runTrees.delete(runId);
  const unconfirmed: string[] = [];
  const stopped: RunTreeEntry[] = [];
  const recorder = nodeProcessRecorder;
  await Promise.all(
    entries.map(async entry => {
      const failed = (reason: string): void => {
        unconfirmed.push(`process group ${String(entry.pgid)} of node ${entry.nodeId} (${reason})`);
      };
      if (entry.tree === undefined) return failed(entry.unconfirmed ?? 'not stopped');
      try {
        if (await entry.tree.stop('SIGKILL')) stopped.push(entry);
        else failed('its root exited, and the tree can no longer be reached');
      } catch (error) {
        failed(error instanceof Error ? error.message : String(error));
      } finally {
        if (recorder?.mode === 'detached-posix') recorder.forget(entry.tree);
      }
    })
  );
  if (process.platform === 'win32' || stopped.length === 0) return unconfirmed;
  try {
    await confirmProcessGroupsGone(
      stopped.map(entry => entry.pgid),
      RUN_TREE_CONFIRM_MS
    );
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    for (const entry of stopped)
      unconfirmed.push(`process group ${String(entry.pgid)} of node ${entry.nodeId} (${reason})`);
  }
  return unconfirmed;
}

function settleOwnedGroup(
  group: OwnedGroup,
  closed: { code: number | null; signal: string | null }
): { stdout: string; stderr: string } {
  if (group.terminationError) failWithSurvivingTree(group, group.terminationError);
  // The Windows stop ends the root with exit code 1; a node deadline keeps the SIGTERM that
  // child.kill reported for it, as documented for `exit_code`.
  const exit =
    group.node && group.termination && !group.posix ? { code: null, signal: 'SIGTERM' } : closed;
  const output = {
    stdout: Buffer.concat(group.stdout.chunks).toString('utf8'),
    stderr: Buffer.concat(group.stderr.chunks).toString('utf8'),
  };
  if (group.timedOut || group.cancelled || group.failure || exit.code !== 0)
    throw ownedGroupRejection(group, exit, output);
  if (group.inputError) throw Object.assign(group.inputError, output);
  return output;
}

function failWithSurvivingTree(group: OwnedGroup, terminationError: Error): void {
  group.failure ??= new Error(
    group.cancelled
      ? 'Command cancelled'
      : group.node
        ? `Command timed out after ${group.timeout} ms`
        : 'Setup process group termination failed'
  );
  group.failure.message += `; could not terminate subprocess tree: ${terminationError.message}`;
}

function ownedGroupRejection(
  group: OwnedGroup,
  exit: { code: number | null; signal: string | null },
  output: { stdout: string; stderr: string }
): Error {
  const { cmd, args, failure, timedOut, cancelled } = group;
  return Object.assign(
    failure ??
      new Error(
        timedOut
          ? `Command timed out after ${group.timeout} ms`
          : cancelled
            ? 'Command cancelled'
            : `Command failed: ${cmd} ${args.join(' ')}\n${output.stderr}`
      ),
    {
      ...output,
      ...(!failure ? { code: exit.code } : {}),
      signal: exit.signal,
      timedOut,
      ...(group.terminationError ? { treeSurvived: true as const } : {}),
      ...(cancelled ? { cancelled: true as const } : {}),
      cmd: `${cmd} ${args.join(' ')}`,
      spawnargs: args,
    }
  );
}
