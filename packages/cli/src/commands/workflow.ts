/**
 * The `archon workflow` route module `cli.ts` loads: every subcommand's entry point, and
 * the maintenance commands (session reset, history cleanup, event emit).
 */

import { checkoutSharedEventDataSchema } from '@archon/workflows/schemas/workflow-event';
import type { WorkflowHost } from '@archon/core/workflows/host-store';
import { isDurableWorkflowEventType, type WorkflowEventType } from '@archon/workflows/store';
import { writeStdout } from '../utils/stdout';
import { getLog, resolveRunIdArg } from './workflow-shared';

export {
  WORKFLOW_CHANGE_USAGE,
  WORKFLOW_END_USAGE,
  WORKFLOW_ITEMS_USAGE,
  WORKFLOW_LANDING_USAGE,
  WORKFLOW_LINK_USAGE,
  WORKFLOW_MERGED_USAGE,
  WORKFLOW_NOTICE_USAGE,
  WORKFLOW_PRIORITY_USAGE,
  WORKFLOW_RESULT_USAGE,
  WORKFLOW_RULE_USAGE,
  WORKFLOW_TITLE_USAGE,
} from './workflow-command-usage';

// Each subcommand loads its own module on first call. A static re-export would make
// every `archon workflow` invocation load every command's graph, workflow discovery
// and the loader included; scripts/check-cli-import-boundary.ts holds that line.
type RunOwnedModule = typeof import('./workflow-run-owned');
type CleanupModule = typeof import('./workflow-cleanup');
type GetModule = typeof import('./workflow-get');
type QueryModule = typeof import('./workflow-query');
type ItemRunsModule = typeof import('./workflow-item-runs');
type AttentionModule = typeof import('./workflow-attention');
type NoticeModule = typeof import('./workflow-notice');
type RuleModule = typeof import('./workflow-rule');
type EndModule = typeof import('./workflow-end');
type ItemsModule = typeof import('./workflow-items');
type ResultModule = typeof import('./workflow-result');
type MergedModule = typeof import('./workflow-merged');
type LandingModule = typeof import('./workflow-landing');
type ChangeModule = typeof import('./workflow-change');
type TitleModule = typeof import('./workflow-title');
type PriorityModule = typeof import('./workflow-priority');
type LinkModule = typeof import('./workflow-link');
type AttentionOperationsModule = typeof import('./attention-operations');
type ControlModule = typeof import('./workflow-control');

export async function workflowRunCommand(
  ...args: Parameters<RunOwnedModule['workflowRunCommand']>
): ReturnType<RunOwnedModule['workflowRunCommand']> {
  return (await import('./workflow-run-owned')).workflowRunCommand(...args);
}
export async function workflowCleanupCommand(
  ...args: Parameters<CleanupModule['workflowCleanupCommand']>
): ReturnType<CleanupModule['workflowCleanupCommand']> {
  return (await import('./workflow-cleanup')).workflowCleanupCommand(...args);
}
export async function workflowOrphanCleanupCommand(
  ...args: Parameters<CleanupModule['workflowOrphanCleanupCommand']>
): ReturnType<CleanupModule['workflowOrphanCleanupCommand']> {
  return (await import('./workflow-cleanup')).workflowOrphanCleanupCommand(...args);
}
export async function workflowRetentionCommand(
  ...args: Parameters<CleanupModule['workflowRetentionCommand']>
): ReturnType<CleanupModule['workflowRetentionCommand']> {
  return (await import('./workflow-cleanup')).workflowRetentionCommand(...args);
}
export async function workflowGetCommand(
  ...args: Parameters<GetModule['workflowGetCommand']>
): ReturnType<GetModule['workflowGetCommand']> {
  return (await import('./workflow-get')).workflowGetCommand(...args);
}
export async function workflowLogsCommand(
  ...args: Parameters<QueryModule['workflowLogsCommand']>
): ReturnType<QueryModule['workflowLogsCommand']> {
  return (await import('./workflow-query')).workflowLogsCommand(...args);
}
export async function workflowRunsCommand(
  ...args: Parameters<QueryModule['workflowRunsCommand']>
): ReturnType<QueryModule['workflowRunsCommand']> {
  return (await import('./workflow-query')).workflowRunsCommand(...args);
}
export async function workflowStatusCommand(
  ...args: Parameters<QueryModule['workflowStatusCommand']>
): ReturnType<QueryModule['workflowStatusCommand']> {
  return (await import('./workflow-query')).workflowStatusCommand(...args);
}
export async function workflowWaitCommand(
  ...args: Parameters<QueryModule['workflowWaitCommand']>
): ReturnType<QueryModule['workflowWaitCommand']> {
  return (await import('./workflow-query')).workflowWaitCommand(...args);
}
export async function workflowAbandonItemCommand(
  ...args: Parameters<ItemRunsModule['workflowAbandonItemCommand']>
): ReturnType<ItemRunsModule['workflowAbandonItemCommand']> {
  return (await import('./workflow-item-runs')).workflowAbandonItemCommand(...args);
}
export async function workflowCancelItemCommand(
  ...args: Parameters<ItemRunsModule['workflowCancelItemCommand']>
): ReturnType<ItemRunsModule['workflowCancelItemCommand']> {
  return (await import('./workflow-item-runs')).workflowCancelItemCommand(...args);
}
export async function workflowWaitItemCommand(
  ...args: Parameters<ItemRunsModule['workflowWaitItemCommand']>
): ReturnType<ItemRunsModule['workflowWaitItemCommand']> {
  return (await import('./workflow-item-runs')).workflowWaitItemCommand(...args);
}
export async function workflowAttentionCommand(
  ...args: Parameters<AttentionModule['workflowAttentionCommand']>
): ReturnType<AttentionModule['workflowAttentionCommand']> {
  return (await import('./workflow-attention')).workflowAttentionCommand(...args);
}
export async function workflowAttentionLabelCommand(
  ...args: Parameters<AttentionModule['workflowAttentionLabelCommand']>
): ReturnType<AttentionModule['workflowAttentionLabelCommand']> {
  return (await import('./workflow-attention')).workflowAttentionLabelCommand(...args);
}
export async function workflowNoticeCommand(
  ...args: Parameters<NoticeModule['workflowNoticeCommand']>
): ReturnType<NoticeModule['workflowNoticeCommand']> {
  return (await import('./workflow-notice')).workflowNoticeCommand(...args);
}
export async function workflowRuleCommand(
  ...args: Parameters<RuleModule['workflowRuleCommand']>
): ReturnType<RuleModule['workflowRuleCommand']> {
  return (await import('./workflow-rule')).workflowRuleCommand(...args);
}
export async function workflowEndCommand(
  ...args: Parameters<EndModule['workflowEndCommand']>
): ReturnType<EndModule['workflowEndCommand']> {
  return (await import('./workflow-end')).workflowEndCommand(...args);
}
export async function workflowItemsCommand(
  ...args: Parameters<ItemsModule['workflowItemsCommand']>
): ReturnType<ItemsModule['workflowItemsCommand']> {
  return (await import('./workflow-items')).workflowItemsCommand(...args);
}
export async function workflowResultCommand(
  ...args: Parameters<ResultModule['workflowResultCommand']>
): ReturnType<ResultModule['workflowResultCommand']> {
  return (await import('./workflow-result')).workflowResultCommand(...args);
}
export async function workflowMergedCommand(
  ...args: Parameters<MergedModule['workflowMergedCommand']>
): ReturnType<MergedModule['workflowMergedCommand']> {
  return (await import('./workflow-merged')).workflowMergedCommand(...args);
}
export async function workflowLandingCommand(
  ...args: Parameters<LandingModule['workflowLandingCommand']>
): ReturnType<LandingModule['workflowLandingCommand']> {
  return (await import('./workflow-landing')).workflowLandingCommand(...args);
}
export async function workflowChangeCommand(
  ...args: Parameters<ChangeModule['workflowChangeCommand']>
): ReturnType<ChangeModule['workflowChangeCommand']> {
  return (await import('./workflow-change')).workflowChangeCommand(...args);
}
export async function workflowTitleCommand(
  ...args: Parameters<TitleModule['workflowTitleCommand']>
): ReturnType<TitleModule['workflowTitleCommand']> {
  return (await import('./workflow-title')).workflowTitleCommand(...args);
}
export async function workflowPriorityCommand(
  ...args: Parameters<PriorityModule['workflowPriorityCommand']>
): ReturnType<PriorityModule['workflowPriorityCommand']> {
  return (await import('./workflow-priority')).workflowPriorityCommand(...args);
}
export async function workflowLinkCommand(
  ...args: Parameters<LinkModule['workflowLinkCommand']>
): ReturnType<LinkModule['workflowLinkCommand']> {
  return (await import('./workflow-link')).workflowLinkCommand(...args);
}
/** The usage line of attention operation `name`'s command. */
export async function attentionOperationUsage(
  name: Parameters<AttentionOperationsModule['attentionOperationCommand']>[1]
): Promise<string> {
  return (await import('./attention-operations')).ATTENTION_OPERATION_COMMANDS[name].usage;
}
export async function attentionOperationCommand(
  ...args: Parameters<AttentionOperationsModule['attentionOperationCommand']>
): ReturnType<AttentionOperationsModule['attentionOperationCommand']> {
  return (await import('./attention-operations')).attentionOperationCommand(...args);
}
export async function workflowAbandonCommand(
  ...args: Parameters<ControlModule['workflowAbandonCommand']>
): ReturnType<ControlModule['workflowAbandonCommand']> {
  return (await import('./workflow-control')).workflowAbandonCommand(...args);
}
export async function workflowAnswerCommand(
  ...args: Parameters<ControlModule['workflowAnswerCommand']>
): ReturnType<ControlModule['workflowAnswerCommand']> {
  return (await import('./workflow-control')).workflowAnswerCommand(...args);
}
export async function workflowApproveCommand(
  ...args: Parameters<ControlModule['workflowApproveCommand']>
): ReturnType<ControlModule['workflowApproveCommand']> {
  return (await import('./workflow-control')).workflowApproveCommand(...args);
}
export async function workflowCancelCommand(
  ...args: Parameters<ControlModule['workflowCancelCommand']>
): ReturnType<ControlModule['workflowCancelCommand']> {
  return (await import('./workflow-control')).workflowCancelCommand(...args);
}
export async function workflowPauseCommand(
  ...args: Parameters<ControlModule['workflowPauseCommand']>
): ReturnType<ControlModule['workflowPauseCommand']> {
  return (await import('./workflow-control')).workflowPauseCommand(...args);
}
export async function workflowRejectCommand(
  ...args: Parameters<ControlModule['workflowRejectCommand']>
): ReturnType<ControlModule['workflowRejectCommand']> {
  return (await import('./workflow-control')).workflowRejectCommand(...args);
}
export async function workflowRespondCommand(
  ...args: Parameters<ControlModule['workflowRespondCommand']>
): ReturnType<ControlModule['workflowRespondCommand']> {
  return (await import('./workflow-control')).workflowRespondCommand(...args);
}
export async function workflowResumeCommand(
  ...args: Parameters<ControlModule['workflowResumeCommand']>
): ReturnType<ControlModule['workflowResumeCommand']> {
  return (await import('./workflow-control')).workflowResumeCommand(...args);
}

/**
 * Reset persisted per-node provider sessions for a workflow.
 */
export async function workflowResetSessionsCommand(
  host: WorkflowHost,
  workflowName: string,
  options: { scope?: string; node?: string; yes?: boolean; json?: boolean }
): Promise<void> {
  const { resetWorkflowNodeSessions } = host.operations;

  if (!options.scope && !options.yes) {
    throw new Error(
      `Refusing to delete every persisted session for workflow '${workflowName}' across all scopes without confirmation.\n` +
        'Pass --scope <key> to narrow, or --yes to confirm cross-scope reset.'
    );
  }
  try {
    const { deleted } = await resetWorkflowNodeSessions({
      workflow_name: workflowName,
      scope_key: options.scope,
      node_id: options.node,
    });
    if (options.json) {
      await writeStdout(
        `${JSON.stringify({
          workflow: workflowName,
          deleted,
          scope: options.scope ?? null,
          node: options.node ?? null,
        })}\n`
      );
    } else if (deleted === 0) {
      console.log(`No persisted sessions matched for workflow '${workflowName}'.`);
    } else {
      const scope = options.scope ? ` in scope '${options.scope}'` : ' across all scopes';
      const node = options.node ? ` for node '${options.node}'` : '';
      console.log(
        `Deleted ${deleted} persisted session(s) for workflow '${workflowName}'${node}${scope}.`
      );
    }
  } catch (error) {
    const err = error as Error;
    getLog().error({ err, workflowName, ...options }, 'cli.workflow_reset_sessions_failed');
    throw new Error(`Failed to reset workflow sessions: ${err.message}`);
  }
}

export { isWorkflowEventType } from '@archon/workflows/store';

/**
 * Emit a workflow event directly to the database.
 * Required event writes propagate storage failures; ordinary observability remains best-effort.
 */
export async function workflowEventEmitCommand(
  host: WorkflowHost,
  runId: string,
  eventType: WorkflowEventType,
  data?: Record<string, unknown>,
  cwd?: string
): Promise<void> {
  const resolvedId = await resolveRunIdArg(host, runId, cwd, 'require-match');
  const store = host.deps.store;
  if (eventType === 'workflow.checkout_shared') {
    await store.persistWorkflowEvent({
      workflow_run_id: resolvedId,
      event_type: eventType,
      data: checkoutSharedEventDataSchema.parse(data),
    });
    console.log(`Event persisted: ${eventType} for run ${resolvedId}`);
    return;
  }
  if (isDurableWorkflowEventType(eventType)) {
    await store.persistWorkflowEvent({
      workflow_run_id: resolvedId,
      event_type: eventType,
      data,
    });
    console.log(`Event persisted: ${eventType} for run ${resolvedId}`);
    return;
  }
  await store.createWorkflowEvent({
    workflow_run_id: resolvedId,
    event_type: eventType,
    data,
  });
  // createWorkflowEvent is non-throwing (fire-and-forget) — the event may not
  // have been persisted if the DB was unavailable. Check server logs if missing.
  console.log(`Event submitted (best-effort): ${eventType} for run ${resolvedId}`);
}
