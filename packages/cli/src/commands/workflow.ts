/**
 * The `archon workflow` route module `cli.ts` loads: every subcommand's entry point, and
 * the maintenance commands (event emit).
 */

import { checkoutSharedEventDataSchema } from '@archon/workflows/schemas/workflow-event';
import type { CliCommandHost } from '../utils/command-host';
import { isDurableWorkflowEventType, type WorkflowEventType } from '@archon/workflows/store';
import { resolveRunIdArg } from './workflow-shared';

export {
  WORKFLOW_ITEMS_USAGE,
  WORKFLOW_NOTICE_USAGE,
  WORKFLOW_RESULT_USAGE,
} from './workflow-command-usage';

// Each subcommand loads its own module on first call. A static re-export would make
// every `archon workflow` invocation load every command's graph, workflow discovery
// and the loader included; scripts/check-cli-import-boundary.ts holds that line.
type RunOwnedModule = typeof import('./workflow-run-owned');
type GetModule = typeof import('./workflow-get');
type QueryModule = typeof import('./workflow-query');
type ItemRunsModule = typeof import('./workflow-item-runs');
type AttentionModule = typeof import('./workflow-attention');
type NoticeModule = typeof import('./workflow-notice');
type ItemsModule = typeof import('./workflow-items');
type ResultModule = typeof import('./workflow-result');
type OperatorOperationsModule = typeof import('./operator-operations');
type ControlModule = typeof import('./workflow-control');

export async function workflowDryRunCommand(
  ...args: Parameters<RunOwnedModule['workflowDryRunCommand']>
): ReturnType<RunOwnedModule['workflowDryRunCommand']> {
  return (await import('./workflow-run-owned')).workflowDryRunCommand(...args);
}
export async function workflowTryCommand(
  ...args: Parameters<OperatorOperationsModule['workflowTryCommand']>
): ReturnType<OperatorOperationsModule['workflowTryCommand']> {
  return (await import('./operator-operations')).workflowTryCommand(...args);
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
export async function workflowNoticeCommand(
  ...args: Parameters<NoticeModule['workflowNoticeCommand']>
): ReturnType<NoticeModule['workflowNoticeCommand']> {
  return (await import('./workflow-notice')).workflowNoticeCommand(...args);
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
export async function cliOperatorOperation(
  ...args: Parameters<OperatorOperationsModule['cliOperatorOperation']>
): ReturnType<OperatorOperationsModule['cliOperatorOperation']> {
  return (await import('./operator-operations')).cliOperatorOperation(...args);
}
export async function cliContinueResumedRun(
  ...args: Parameters<ControlModule['cliContinueResumedRun']>
): ReturnType<ControlModule['cliContinueResumedRun']> {
  return (await import('./workflow-control')).cliContinueResumedRun(...args);
}

export { isWorkflowEventType } from '@archon/workflows/store';

/**
 * Emit a workflow event directly to the database.
 * Required event writes propagate storage failures; ordinary observability remains best-effort.
 */
export async function workflowEventEmitCommand(
  host: CliCommandHost,
  runId: string,
  eventType: WorkflowEventType,
  data?: Record<string, unknown>,
  cwd?: string
): Promise<void> {
  const resolvedId = await resolveRunIdArg(host, runId, cwd, 'require-match');
  const { writers } = host;
  if (eventType === 'workflow.checkout_shared') {
    await writers.persistWorkflowEvent({
      workflow_run_id: resolvedId,
      event_type: eventType,
      data: checkoutSharedEventDataSchema.parse(data),
    });
    console.log(`Event persisted: ${eventType} for run ${resolvedId}`);
    return;
  }
  if (isDurableWorkflowEventType(eventType)) {
    await writers.persistWorkflowEvent({
      workflow_run_id: resolvedId,
      event_type: eventType,
      data,
    });
    console.log(`Event persisted: ${eventType} for run ${resolvedId}`);
    return;
  }
  await writers.createWorkflowEvent({
    workflow_run_id: resolvedId,
    event_type: eventType,
    data,
  });
  // createWorkflowEvent is non-throwing (fire-and-forget) — the event may not
  // have been persisted if the DB was unavailable. Check server logs if missing.
  console.log(`Event submitted (best-effort): ${eventType} for run ${resolvedId}`);
}
