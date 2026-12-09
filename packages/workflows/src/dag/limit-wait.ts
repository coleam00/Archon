/**
 * The wait a failed DAG pass takes on a provider or forge limit instead of failing: whether
 * the pass may wait, the pause, and what the conversation is told.
 */
import { randomUUID } from 'node:crypto';
import type { WorkflowUsageLimitWaitContext } from '../schemas';
import {
  aggregateFailureLimit,
  rootFailures,
  nodeLimitOf,
  type NodeLimit,
} from '../executor-shared';
import { forgeWriteRecorded } from '../forge-limit';
import { safeSendMessage } from '../platform-messages';
import { getLog } from './log';
import { statusAfterPauseFailure } from './pause';
import type { RunTerminalContext } from './run-terminal';

/**
 * The wait a failed pass takes instead of failing, when its failed nodes with no failure
 * upstream of them ({@link rootFailures}) are limits that {@link aggregateFailureLimit}, the
 * rule an aggregate node applies to its own failures, reports as one: all of one source
 * (provider or forge), with no other failure beside them. The run cannot progress before the
 * last of their deadlines (a usage limit's reported reset; a provider or forge rate limit's
 * reported reset when still ahead, else a jittered backoff), so it waits for it if it is
 * still ahead. An expired usage reset does not prevent waiting for another node's later
 * deadline: continuation retries both failed nodes. Any other failure, a pass mixing
 * provider and forge limits, a usage limit without a reported reset, no deadline still
 * ahead, `autoResumeOnQuotaReset: false`, or a container run (the continuation host does not
 * continue one) leaves the run to fail. A forge-limit wait also fails the run when the run
 * recorded a forge write that applied or may have ({@link forgeWriteRecorded}), since the
 * wake could send it again. Only typed facts say a limit is hit; the error text never does.
 */
async function usageLimitWait(
  ctx: RunTerminalContext
): Promise<{ wait: WorkflowUsageLimitWaitContext; limit: NodeLimit } | undefined> {
  const { deps, workflowRun, config, execContext } = ctx;
  const skip = async (
    nodeId: string,
    reason:
      | 'reset_unavailable'
      | 'disabled'
      | 'reset_passed'
      | 'container_unsupported'
      | 'forge_write_would_repeat'
  ): Promise<undefined> => {
    await deps.store.createWorkflowEvent({
      workflow_run_id: workflowRun.id,
      event_type: 'quota_resume_skipped',
      step_name: nodeId,
      data: { reason },
    });
    return undefined;
  };
  const now = Date.now();
  // The same rule an aggregate node applies to its own failures picks the limit.
  const roots = rootFailures(ctx.workflow.nodes, ctx.nodeOutputs);
  const limit = nodeLimitOf(
    aggregateFailureLimit(
      roots.map(root => root.output),
      now,
      ctx.limitDeadline
    )
  );
  const nodeId = roots.find(root => nodeLimitOf(root.output)?.failure === limit?.failure)?.nodeId;
  if (limit === undefined || nodeId === undefined) return undefined;
  const resumeAt = ctx.limitDeadline(limit, now);
  if (resumeAt === undefined) return skip(nodeId, 'reset_unavailable');
  if (config.workflows?.autoResumeOnQuotaReset === false) return skip(nodeId, 'disabled');
  if (resumeAt <= now) return skip(nodeId, 'reset_passed');
  if (execContext.kind === 'container') return skip(nodeId, 'container_unsupported');
  if (limit.source === 'forge' && (await forgeWriteRecorded(deps.store, workflowRun.id)))
    return skip(nodeId, 'forge_write_would_repeat');
  return {
    wait: {
      owner: 'node',
      nodeId,
      kind: 'quota',
      source: limit.source,
      pauseId: randomUUID(),
      waitingSince: new Date(now).toISOString(),
      resumeAt: new Date(resumeAt).toISOString(),
    },
    limit,
  };
}

/** What the paused run's conversation is told about the limit it waits on. */
function usageLimitMessage(
  workflowName: string,
  wait: WorkflowUsageLimitWaitContext,
  limit: NodeLimit
): string {
  if (limit.source === 'forge')
    return (
      `⏸️ Workflow '${workflowName}' hit a forge rate limit on ${limit.failure.operation} at node ` +
      `'${wait.nodeId}'. It tries again at ${wait.resumeAt}; resume it to try sooner, or ` +
      'abandon it to stop it.'
    );
  return limit.failure.class === 'rate_limited'
    ? `⏸️ Workflow '${workflowName}' hit a provider rate limit at node '${wait.nodeId}' ` +
        `and ran out of retries. It tries again at ${wait.resumeAt}; resume it to try ` +
        'sooner, or abandon it to stop it.'
    : `⏸️ Workflow '${workflowName}' hit a provider usage limit at node '${wait.nodeId}'. ` +
        `It waits until the limit resets at ${wait.resumeAt}, then continues.`;
}

/** Pause the run on a provider or forge limit wait. False when the pass must fail instead. */
export async function pauseForUsageLimit(ctx: RunTerminalContext): Promise<boolean> {
  const { deps, workflowRun, workflow, platform, conversationId } = ctx;
  const paused = await usageLimitWait(ctx);
  if (paused === undefined) return false;
  const { wait, limit } = paused;
  try {
    await deps.store.pauseWorkflowRunForWait(workflowRun.id, wait, {
      kind: 'started',
      stepName: wait.nodeId,
    });
  } catch (pauseError) {
    // A run cancelled or paused meanwhile keeps that status, exactly as the failure
    // branches below leave it.
    const status = await statusAfterPauseFailure(deps.store, workflowRun.id, pauseError);
    if (status === 'running') throw pauseError;
    getLog().warn({ workflowRunId: workflowRun.id }, 'dag.usage_limit_wait_status_changed');
    return true;
  }
  getLog().info(
    {
      workflowRunId: workflowRun.id,
      nodeId: wait.nodeId,
      resumeAt: wait.resumeAt,
      source: wait.source,
    },
    'dag.usage_limit_wait_started'
  );
  await safeSendMessage(platform, conversationId, usageLimitMessage(workflow.name, wait, limit), {
    workflowId: workflowRun.id,
  });
  return true;
}
