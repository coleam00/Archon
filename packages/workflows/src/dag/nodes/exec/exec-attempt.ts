/**
 * One attempt of a bash or script step: from its resolved text to completed, skipped or
 * failed. This is the only place that decides how a step ends. A run and a dry run both call
 * it and differ in the {@link ExecSite} they pass and in what they record of the
 * {@link ExecEnd}, so a rule about these steps added here holds in both.
 */
import { resolveBashPath } from '@archon/git';
import type { ExecutionContext } from '@archon/provider-contract';
import type { ArtifactPointerRun } from '../../../artifact-pointer';
import { bashInvocation } from '../../../bash-invocation';
import type { ExecInputSource } from '../../../exec-input-validation';
import {
  formatHostSpawnFailure,
  formatSubprocessFailure,
  retainStreamTail,
  type SubprocessFailure,
} from '../../../executor-shared';
import type { ExecNode, SkipCause } from '../../../schemas';
import {
  hostSpawnFailure,
  isSubprocessTimeout,
  type RawSubprocessRejection,
  type runSubprocess,
} from '../../../subprocess';
import type { WorkflowSourceRoots } from '../../../workflow-source';
import { RunSourceUnreadableError } from '../../node-source';
import {
  ExecOutputContractError,
  assertExecArtifactPointers,
  certifyExecOutput,
  execNodeKind,
  execNodeLabel,
  type CertifiedExecOutput,
} from './exec-output';
import {
  recheckNamedScriptSource,
  resolveScriptInvocation,
  type ExecSource,
} from './script-source';

/** What an exec node runs: the executable, its argv and what it reads on stdin. */
export interface ExecInvocation {
  command: string;
  args: string[];
  input?: string;
}

/** What every exec node's subprocess gets, wherever the step runs. */
type ExecSpawnOptions = Pick<
  Parameters<typeof runSubprocess>[3],
  'cwd' | 'timeout' | 'endTreeOnTimeout' | 'env'
> & { input?: string };

/** Where a step runs and what stands around it: the part a run and a dry run do differently. */
export interface ExecSite {
  /** The directory the code runs in. */
  cwd: string;
  execContext: ExecutionContext;
  /** Where a named script is read from. */
  workflowSourceRoots: WorkflowSourceRoots;
  artifactsDir: string;
  /** The step's persisted name, which an unreadable source is reported under. */
  stepName: string;
  /** The run whose artifacts a returned pointer may name. */
  run: ArtifactPointerRun;
  /** Runs the command and keeps what the surroundings retain of it. */
  spawn: (
    command: string,
    args: string[],
    options: ExecSpawnOptions
  ) => ReturnType<typeof runSubprocess>;
  /** Told the bounded tail of what a successful command wrote to stderr. */
  onStderr?: (tail: string) => Promise<void>;
}

/** How an attempt ended, before anything is recorded. */
export type ExecEnd =
  | { status: 'completed'; certified: CertifiedExecOutput }
  | { status: 'skipped'; cause: Extract<SkipCause, { kind: 'timeout' }> }
  | ExecFailure
  /** The script could not be resolved, so nothing ran. */
  | { status: 'failed'; failureKind: 'config'; error: string };

/** A command that ran, or could not be started, and did not give the node its output. */
interface ExecFailure {
  status: 'failed';
  failureKind: 'output_contract' | 'cancelled' | 'timeout' | 'exec_failed';
  error: string;
  retryable?: false;
  exitCode?: number;
  capturedOutput: SubprocessFailure['capturedOutput'];
  /** Sanitized fields for the log: never the command line. */
  logFields: SubprocessFailure['logFields'];
}

/**
 * Take one attempt from the step's source to its end. `env` builds the environment once the
 * command is known; it is given the authored body that delivery scans.
 * @throws what `env` throws, or an unreadable source. Nothing ran then, and a throw is never
 * retried, while a returned failure is offered to the step's `retry:`.
 */
export async function attemptExec(
  site: ExecSite,
  node: ExecNode,
  source: ExecSource,
  env: (body: ExecInputSource) => Promise<NodeJS.ProcessEnv>
): Promise<ExecEnd> {
  if (node.runtime === 'sh') {
    const shellEnv = await env(source.body);
    // Built inside the attempt's catch, so text the builder refuses (a NUL byte) fails the
    // node like any other exec failure.
    return runAttempt(site, node, resolveBashPath(), () => bashInvocation(source.text), shellEnv);
  }
  const invocation = resolveScriptInvocation(site, node, source, 'node');
  if ('errorMsg' in invocation)
    return { status: 'failed', failureKind: 'config', error: invocation.errorMsg };
  const scriptEnv = await env(source.body);
  await recheckNamedScriptSource(source, site.stepName);
  return runAttempt(site, node, invocation.command, () => invocation, scriptEnv);
}

/** `command` is known up front because the spawn diagnostics name it. */
async function runAttempt(
  site: ExecSite,
  node: ExecNode,
  command: string,
  prepare: () => Omit<ExecInvocation, 'command'>,
  env: NodeJS.ProcessEnv
): Promise<ExecEnd> {
  try {
    const certified = await runExecInvocation(site, node, { command, ...prepare() }, env);
    return { status: 'completed', certified };
  } catch (error) {
    // A script's unreadable source is a source failure, not a node failure.
    if (execNodeKind(node) === 'script' && error instanceof RunSourceUnreadableError) throw error;
    return execFailureEnd(site, node, command, error);
  }
}

/**
 * Run the invocation, relay its stderr tail and certify its stdout against the node's
 * declared contract (#2453). Agent tools call this directly; they record their own outcome.
 * @throws the subprocess rejection, or ExecOutputContractError when stdout breaks the contract.
 */
export async function runExecInvocation(
  site: ExecSite,
  node: ExecNode,
  { command, args, input }: ExecInvocation,
  env: NodeJS.ProcessEnv
): Promise<CertifiedExecOutput> {
  const { stdout, stderr, credentialValues } = await site.spawn(command, args, {
    cwd: site.cwd,
    timeout: node.timeout,
    endTreeOnTimeout: true,
    input,
    env,
  });

  // Trim trailing newline from stdout (common shell behavior)
  const trimmedStdout = stdout.replace(/\n$/, '');

  // The node may write up to the output limit to stderr; relay only the bounded tail
  // the retained evidence keeps, so a verbose success cannot flood a chat or the log.
  const stderrTail = retainStreamTail(stderr);
  if (stderrTail) await site.onStderr?.(stderrTail);

  // A declared output_format makes this node's stdout a contract: the canonical document
  // replaces the raw text. Runs AFTER the stderr relay so a contract failure never
  // swallows the node's own diagnostics.
  const certified = certifyExecOutput(node, trimmedStdout, credentialValues);
  await assertExecArtifactPointers(site.run, node, certified.structuredOutput);
  return certified;
}

function execFailureEnd(site: ExecSite, node: ExecNode, command: string, error: unknown): ExecEnd {
  const err = error as RawSubprocessRejection;
  // A contract failure (#2453) is Archon's own diagnosis of stdout, not a subprocess
  // rejection. Report it verbatim and keep it outside subprocess classification.
  const contractFailure = error instanceof ExecOutputContractError;
  const isTimeout = !contractFailure && isSubprocessTimeout(err);
  if (isTimeout && node.on_timeout === 'skip') {
    return { status: 'skipped', cause: { kind: 'timeout' } };
  }
  const label = execNodeLabel(node);
  // Always run the formatter so logs get sanitized fields regardless of which
  // user-facing branch we end up in — the timeout message also contains the
  // full `Command failed: <command> <args>` line and would otherwise leak.
  // A container ran `containerCommandName(command)`, not this host path, so only a host
  // run names it.
  const formatted = formatSubprocessFailure(
    err,
    label,
    site.execContext.kind === 'host' ? command : undefined
  );
  const spawnMessage = formatHostSpawnFailure(
    hostSpawnFailure(site.execContext, err),
    node.runtime,
    command,
    label,
    site.cwd
  );
  const failureKind = execFailureKind(err, contractFailure, isTimeout);
  return {
    status: 'failed',
    failureKind,
    error:
      execFailureMessage(node, err, label, { contractFailure, isTimeout, spawnMessage }) ??
      formatted.userMessage,
    // A killed process can still exit with a number (a SIGTERM trap); that status
    // describes the kill, not a failure of the command.
    exitCode: failureKind === 'exec_failed' ? formatted.exitCode : undefined,
    ...(contractFailure ? { retryable: false as const } : {}),
    capturedOutput: formatted.capturedOutput,
    logFields: formatted.logFields,
  };
}

/** The user-facing failure message, or undefined to use the formatter's sanitized one. */
function execFailureMessage(
  node: ExecNode,
  err: RawSubprocessRejection,
  label: string,
  facts: { contractFailure: boolean; isTimeout: boolean; spawnMessage: string | undefined }
): string | undefined {
  if (facts.contractFailure) return err.message;
  if (facts.isTimeout) return `${label} timed out after ${String(node.timeout)}ms`;
  if (err.treeSurvived) return `${label} failed: ${err.message}`;
  if (err.cancelled) return `${label} cancelled`;
  return facts.spawnMessage;
}

function execFailureKind(
  err: RawSubprocessRejection,
  contractFailure: boolean,
  isTimeout: boolean
): ExecFailure['failureKind'] {
  if (contractFailure) return 'output_contract';
  if (err.cancelled) return 'cancelled';
  if (isTimeout) return 'timeout';
  return 'exec_failed';
}
