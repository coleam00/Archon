/**
 * The run, fail and complete path every exec node shares, whatever its kind.
 *
 * `executeBashNode` and `executeScriptNode` each prepare their own invocation (substitution,
 * environment, named-script resolution) and hand it here. From the start record on, both
 * kinds go through this one runner, so a bash node and a script node that see the same
 * subprocess result record the same failure kind and fields, differing only in their label.
 */
import {
  hostSpawnFailure,
  isSubprocessTimeout,
  type RawSubprocessRejection,
} from '../../../subprocess';
import { finishNodeExecution } from '../../../node-execution';
import { type NodeExecutionResult } from '../../../node-record-serialization';
import { type NodeExecutionRecord } from '../../../schemas/node-execution';
import type { ForgeLimit } from '../../../schemas/forge-limit';
import { forgeLimitOfAttempt } from '../../../forge-limit';
import { recordNodeState } from '../../../node-event-write';
import type { ExecNode } from '../../../schemas';
import {
  formatHostSpawnFailure,
  formatSubprocessFailure,
  retainStreamTail,
} from '../../../executor-shared';
import { safeSendMessage, type SendMessageContext } from '../../../platform-messages';
import { getLog } from '../../log';
import { RunSourceUnreadableError } from '../../node-source';
import { beginExecution, observeNodeCheckout, type RunLayersContext } from '../../run-context';
import { formatPersistedNodeOutput } from '../../node-output';
import { runSubprocessUntilRunStops } from '../../run-control';
import {
  EXEC_NODE_KINDS,
  ExecOutputContractError,
  assertExecArtifactPointers,
  certifyExecOutput,
  execNodeKind,
  execNodeLabel,
  recordExecTimeoutSkip,
  type CertifiedExecOutput,
} from './exec-output';

/** What an exec node runs: the executable, its argv and what it reads on stdin. */
export interface ExecInvocation {
  command: string;
  args: string[];
  input?: string;
}

export function execMessageContext(ctx: RunLayersContext, node: ExecNode): SendMessageContext {
  return { workflowId: ctx.workflowRun.id, nodeName: node.id };
}

/** Begin and record an exec node's execution. */
export async function startExecNode(
  ctx: RunLayersContext,
  node: ExecNode
): Promise<NodeExecutionRecord> {
  const iteration = ctx.loopGroupPath.at(-1)?.iteration;
  const execution: NodeExecutionRecord = {
    ...beginExecution(ctx, node, { checkoutStart: await observeNodeCheckout(ctx) }),
    diagnostics: { ...(iteration !== undefined ? { iteration } : {}) },
  };
  const kind = execNodeKind(node);
  // Only a script node's runtime varies (bun or uv); a bash node's start log never carried it.
  getLog().info(
    { nodeId: node.id, type: kind, ...(kind === 'script' ? { runtime: node.runtime } : {}) },
    'dag_node_started'
  );
  await recordNodeState({ store: ctx.deps.store, logDir: ctx.logDir }, execution);
  return execution;
}

/**
 * Run the invocation, relay its stderr tail and certify its stdout against the node's
 * declared contract (#2453). Agent tools call this directly; they record their own outcome.
 * @throws the subprocess rejection, or ExecOutputContractError when stdout breaks the contract.
 */
export async function runExecInvocation(
  ctx: RunLayersContext,
  node: ExecNode,
  { command, args, input }: ExecInvocation,
  env: NodeJS.ProcessEnv
): Promise<CertifiedExecOutput> {
  const { workflowRun } = ctx;
  const kind = EXEC_NODE_KINDS[execNodeKind(node)];
  const { stdout, stderr, credentialValues } = await runSubprocessUntilRunStops(
    ctx.deps.store,
    workflowRun.id,
    node.id,
    ctx.execContext,
    command,
    args,
    {
      cwd: ctx.cwd,
      timeout: node.timeout,
      endTreeOnTimeout: true,
      input,
      env,
      protectedEnvKeys: ctx.config.protectedEnvKeys,
      protectedCredentialValues: ctx.config.protectedCredentialValues,
      retention: {
        logDir: ctx.logDir,
        workflowRunId: workflowRun.id,
        nodeId: node.id,
        label: kind.retentionLabel,
      },
    }
  );

  // Trim trailing newline from stdout (common shell behavior)
  const trimmedStdout = stdout.replace(/\n$/, '');

  // The node may write up to the output limit to stderr; relay only the bounded tail
  // the retained evidence keeps, so a verbose success cannot flood a chat or the log.
  const stderrTail = retainStreamTail(stderr);
  if (stderrTail) {
    getLog().warn({ nodeId: node.id, stderr: stderrTail }, kind.stderrEvent);
    await safeSendMessage(
      ctx.platform,
      ctx.conversationId,
      `${execNodeLabel(node)} stderr:\n\`\`\`\n${stderrTail}\n\`\`\``,
      execMessageContext(ctx, node)
    );
  }

  // A declared output_format makes this node's stdout a contract: the canonical document
  // replaces the raw text. Runs AFTER the stderr relay so a contract failure never
  // swallows the node's own diagnostics.
  const certified = certifyExecOutput(node, trimmedStdout, credentialValues);
  await assertExecArtifactPointers(workflowRun, node, certified.structuredOutput);
  return certified;
}

/**
 * Run an exec node's invocation and record how it ended. `prepare` builds the argv inside
 * the same catch as the subprocess, so an invocation the builder refuses (a NUL byte in a
 * bash body) fails the node like any other exec failure. `command` is known up front
 * because the spawn diagnostics name it.
 */
export async function runAndRecordExec(
  ctx: RunLayersContext,
  node: ExecNode,
  execution: NodeExecutionRecord,
  command: string,
  prepare: () => Omit<ExecInvocation, 'command'>,
  env: NodeJS.ProcessEnv,
  startedAt: number
): Promise<NodeExecutionResult> {
  let certified: CertifiedExecOutput;
  try {
    certified = await runExecInvocation(ctx, node, { command, ...prepare() }, env);
  } catch (error) {
    return recordExecFailure(ctx, node, execution, command, error);
  }
  return recordExecSuccess(ctx, node, execution, certified, startedAt);
}

async function recordExecFailure(
  ctx: RunLayersContext,
  node: ExecNode,
  execution: NodeExecutionRecord,
  command: string,
  error: unknown
): Promise<NodeExecutionResult> {
  // A script's unreadable source is a run-level source failure, not a node failure: let it
  // reach the dispatch boundary (run-layers.ts) as script.ts always has.
  if (execNodeKind(node) === 'script' && error instanceof RunSourceUnreadableError) throw error;
  const err = error as RawSubprocessRejection;
  // A contract failure (#2453) is Archon's own diagnosis of stdout, not a subprocess
  // rejection. Report it verbatim and keep it outside subprocess classification.
  const contractFailure = error instanceof ExecOutputContractError;
  const isTimeout = !contractFailure && isSubprocessTimeout(err);
  if (isTimeout && node.on_timeout === 'skip') {
    return recordExecTimeoutSkip(ctx, execution);
  }
  const label = execNodeLabel(node);
  // Always run the formatter so logs get sanitized fields regardless of which
  // user-facing branch we end up in — the timeout message also contains the
  // full `Command failed: <command> <args>` line and would otherwise leak.
  const formatted = formatSubprocessFailure(err, label);
  const spawnMessage = formatHostSpawnFailure(
    hostSpawnFailure(ctx.execContext, err),
    node.runtime,
    command,
    label,
    ctx.cwd
  );
  const errorMsg =
    execFailureMessage(node, err, label, { contractFailure, isTimeout, spawnMessage }) ??
    formatted.userMessage;

  getLog().error(
    { ...formatted.logFields, nodeId: node.id, nodeType: execNodeKind(node), isTimeout },
    'dag_node_failed'
  );

  const failureKind = execFailureKind(err, contractFailure, isTimeout);
  const forgeLimit =
    failureKind === 'exec_failed' ? await attemptForgeLimit(ctx, execution) : undefined;

  return recordNodeState(
    { store: ctx.deps.store, logDir: ctx.logDir },
    finishNodeExecution(
      execution,
      {
        status: 'failed',
        error: errorMsg,
        // A killed process can still exit with a number (a SIGTERM trap); that status
        // describes the kill, not a failure of the command.
        exitCode: failureKind === 'exec_failed' ? formatted.exitCode : undefined,
        failureKind,
        ...(contractFailure ? { retryable: false as const } : {}),
        // The kind stays `exec_failed`, so node retries are unchanged; the run's
        // provider-limit wait reads the limit once the node's retries are spent.
        ...(forgeLimit !== undefined ? { forgeLimit } : {}),
      },
      formatted.capturedOutput ? { output: formatted.capturedOutput } : {}
    )
  );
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

/**
 * The forge rate limit a failed attempt waits on (`forgeLimitOfAttempt`). A store that
 * cannot be read leaves none, so the node fails as any failure does; the read error is
 * logged, never swallowed silently.
 */
async function attemptForgeLimit(
  ctx: RunLayersContext,
  execution: NodeExecutionRecord
): Promise<ForgeLimit | undefined> {
  try {
    return await forgeLimitOfAttempt(ctx.deps.store, ctx.workflowRun.id, execution.attempt.id);
  } catch (err) {
    getLog().error(
      { err, workflowRunId: ctx.workflowRun.id, nodeId: execution.node.id },
      'dag.exec_forge_limit_read_failed'
    );
    return undefined;
  }
}

function execFailureKind(
  err: RawSubprocessRejection,
  contractFailure: boolean,
  isTimeout: boolean
): 'output_contract' | 'cancelled' | 'timeout' | 'exec_failed' {
  if (contractFailure) return 'output_contract';
  if (err.cancelled) return 'cancelled';
  if (isTimeout) return 'timeout';
  return 'exec_failed';
}

async function recordExecSuccess(
  ctx: RunLayersContext,
  node: ExecNode,
  execution: NodeExecutionRecord,
  certified: CertifiedExecOutput,
  startedAt: number
): Promise<NodeExecutionResult> {
  const output = certified.output;
  const duration = Date.now() - startedAt;
  getLog().info({ nodeId: node.id, durationMs: duration }, 'dag_node_completed');

  const persistedOutput = formatPersistedNodeOutput(output, ctx.artifactsDir);

  return recordNodeState(
    { store: ctx.deps.store, logDir: ctx.logDir },
    finishNodeExecution(
      execution,
      { status: 'completed' },
      {
        durationMs: duration,
        output: {
          text: output,
          structured: certified.structuredOutput,
          declaredOutputPaths: certified.declaredOutputPaths,
          persisted: {
            text: persistedOutput.nodeOutput,
            truncated: persistedOutput.truncated,
            originalBytes: persistedOutput.originalBytes,
            spillPath: persistedOutput.spillPath,
          },
        },
      }
    )
  );
}
