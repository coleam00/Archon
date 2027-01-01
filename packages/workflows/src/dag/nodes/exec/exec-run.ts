/**
 * What a run puts around an exec node's attempt: where it runs, the start record before it and
 * the record of how it ended. Bash and script nodes both go through here, so the same end is
 * recorded with the same fields, differing only in the label.
 */
import { finishNodeExecution } from '../../../node-execution';
import { type NodeExecutionResult } from '../../../node-record-serialization';
import { type NodeExecutionRecord } from '../../../schemas/node-execution';
import { recordNodeState, recordedNodeError } from '../../../node-event-write';
import type { ExecNode } from '../../../schemas';
import { safeSendMessage, type SendMessageContext } from '../../../platform-messages';
import { getLog } from '../../log';
import { beginExecution, observeNodeCheckout, type RunLayersContext } from '../../run-context';
import { formatPersistedNodeOutput } from '../../node-output';
import { runSubprocessUntilRunStops } from '../../run-control';
import type { ExecEnd, ExecSite } from './exec-attempt';
import {
  EXEC_NODE_KINDS,
  execNodeKind,
  execNodeLabel,
  recordExecTimeoutSkip,
  type CertifiedExecOutput,
} from './exec-output';

function execMessageContext(ctx: RunLayersContext, node: ExecNode): SendMessageContext {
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

/** A run's site for a step: its command ends when the run stops, and its streams are retained. */
export function runExecSite(ctx: RunLayersContext, node: ExecNode): ExecSite {
  const { workflowRun, config } = ctx;
  const kind = EXEC_NODE_KINDS[execNodeKind(node)];
  return {
    cwd: ctx.cwd,
    execContext: ctx.execContext,
    workflowSourceRoots: ctx.workflowSourceRoots,
    artifactsDir: ctx.artifactsDir,
    // Namespaced persisted step_name for loop_group bodies ('' → node.id at top level, #2090).
    stepName: ctx.stepNamePrefix + node.id,
    run: workflowRun,
    spawn: (command, args, options) =>
      runSubprocessUntilRunStops(
        ctx.deps.store,
        workflowRun.id,
        node.id,
        ctx.execContext,
        command,
        args,
        {
          ...options,
          protectedEnvKeys: config.protectedEnvKeys,
          protectedCredentialValues: config.protectedCredentialValues,
          retention: {
            logDir: ctx.logDir,
            workflowRunId: workflowRun.id,
            nodeId: node.id,
            label: kind.retentionLabel,
          },
        }
      ),
    onStderr: async tail => {
      getLog().warn({ nodeId: node.id, stderr: tail }, kind.stderrEvent);
      await safeSendMessage(
        ctx.platform,
        ctx.conversationId,
        `${execNodeLabel(node)} stderr:\n\`\`\`\n${tail}\n\`\`\``,
        execMessageContext(ctx, node)
      );
    },
  };
}

/** Record how an exec node's attempt ended. */
export async function recordExecEnd(
  ctx: RunLayersContext,
  node: ExecNode,
  execution: NodeExecutionRecord,
  end: ExecEnd,
  startedAt: number
): Promise<NodeExecutionResult> {
  switch (end.status) {
    case 'completed':
      return recordExecSuccess(ctx, node, execution, end.certified, startedAt);
    case 'skipped':
      return recordExecTimeoutSkip(ctx, execution, end.cause);
    case 'failed':
      return recordExecFailure(ctx, node, execution, end);
  }
}

async function recordExecFailure(
  ctx: RunLayersContext,
  node: ExecNode,
  execution: NodeExecutionRecord,
  end: Extract<ExecEnd, { status: 'failed' }>
): Promise<NodeExecutionResult> {
  const sinks = { store: ctx.deps.store, logDir: ctx.logDir };
  const { error, failureKind } = end;
  if (end.failureKind === 'config') {
    const failed = await recordNodeState(
      sinks,
      finishNodeExecution(
        execution,
        { status: 'failed', error, failureKind },
        { output: { text: '' } }
      )
    );
    await safeSendMessage(
      ctx.platform,
      ctx.conversationId,
      recordedNodeError(failed),
      execMessageContext(ctx, node)
    );
    return failed;
  }
  getLog().error(
    {
      ...end.logFields,
      nodeId: node.id,
      nodeType: execNodeKind(node),
      isTimeout: failureKind === 'timeout',
    },
    'dag_node_failed'
  );
  return recordNodeState(
    sinks,
    finishNodeExecution(
      execution,
      {
        status: 'failed',
        error,
        exitCode: end.exitCode,
        failureKind,
        ...(end.retryable === false ? { retryable: false as const } : {}),
      },
      end.capturedOutput ? { output: end.capturedOutput } : {}
    )
  );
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
