import { queuedResume } from './schemas/pause-cause';
import type { WorkflowRun, WorkflowRunStatus } from './schemas/workflow-run';

export const STALE_PENDING_AGE_MS = 5 * 60 * 1000;
export const WORKFLOW_PATH_LOCK_STATUSES = [
  'running',
  'paused',
] as const satisfies readonly WorkflowRunStatus[];

/**
 * Pending pre-creates stop holding a path after the executor's dispatch window. A queued
 * resume holds none until its resume is admitted (`queuedResume`).
 */
export function holdsWorkflowPath(
  run: { status: WorkflowRunStatus; started_at: Date; metadata: Record<string, unknown> },
  now = Date.now()
): boolean {
  return (
    (WORKFLOW_PATH_LOCK_STATUSES.some(status => status === run.status) && !queuedResume(run)) ||
    (run.status === 'pending' && run.started_at.getTime() > now - STALE_PENDING_AGE_MS)
  );
}

/** Older writers may advance creation time while leaving a stale phase timestamp. */
export function workflowPathPriorityTime(
  run: Pick<WorkflowRun, 'started_at' | 'active_phase_started_at'>
): Date {
  return new Date(
    Math.max(run.started_at.getTime(), run.active_phase_started_at?.getTime() ?? -Infinity)
  );
}
