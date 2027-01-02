/**
 * What a completed run does with the worktrees its end decides about, its own and its
 * completed children's: the notice for one that stays, and the removal of one that goes.
 */
import type { CompletedWorktree, IWorkflowPlatform, WorkflowDeps } from '../deps';
import { logNotice } from '../logger';
import { safeSendMessage } from '../platform-messages';
import type { WorktreeDisposition } from '../schemas/terminal-record';
import { readOwnedWorktree, type WorkflowRun } from '../schemas/workflow-run';
import { getLog } from './log';

interface RetentionContext {
  platform: IWorkflowPlatform;
  conversationId: string;
  logDir: string;
  workflowRun: { id: string };
}

/** What removing a kept checkout would lose, or undefined when keeping it needs no warning. */
function wouldBeLost(disposition: WorktreeDisposition): string | undefined {
  if (disposition.disposition === 'release') return undefined;
  switch (disposition.reason) {
    case 'uncommitted_changes':
      return `it ${disposition.detail ?? 'has uncommitted changes'}`;
    case 'unpushed_commits':
      return `it has ${disposition.detail ?? 'commits on no remote'}`;
    case 'in_use':
      return `${disposition.detail ?? 'another run'} still uses it`;
    case 'check_failed':
      return `the removal check failed (${disposition.detail ?? 'no detail'})`;
    case 'workspace_retained':
    case 'resumable':
    case 'cancelled':
    case 'published_branch':
      return undefined;
  }
}

/** Shared wording for both the transcript notice row and the platform warning message. */
function retentionWarningText(path: string, why: string): string {
  return `Kept worktree ${path}: ${why}. It stays listed by \`archon isolation list\`.`;
}

async function sendRetentionWarning(
  ctx: RetentionContext,
  path: string,
  why: string
): Promise<void> {
  await safeSendMessage(ctx.platform, ctx.conversationId, `⚠️ ${retentionWarningText(path, why)}`, {
    workflowId: ctx.workflowRun.id,
  });
}

/**
 * Judge the worktrees of the completed children this run started. Optional cleanup like the
 * run's own: a failure lists none and never blocks the completion write.
 */
export async function assessChildWorktrees(
  deps: WorkflowDeps,
  run: WorkflowRun
): Promise<CompletedWorktree[]> {
  if (!deps.completedRunWorktree) return [];
  try {
    const children = (await deps.store.findChildRuns(run.id)).filter(
      child => child.status === 'completed' && readOwnedWorktree(child.metadata)
    );
    if (children.length === 0) return [];
    return await deps.completedRunWorktree.assessChildren(run, children);
  } catch (err) {
    getLog().warn({ err, workflowRunId: run.id }, 'workflow.child_worktrees_assess_failed');
    return [];
  }
}

/**
 * Record a kept worktree's notice in the transcript. Called before the terminal status write
 * commits, so `workflow run` and `workflow logs --follow` read it before
 * `status === 'completed'` ends the follow.
 */
export async function noteKeptWorktree(
  ctx: RetentionContext,
  { path, disposition }: CompletedWorktree
): Promise<void> {
  const why = wouldBeLost(disposition);
  if (why) await logNotice(ctx.logDir, ctx.workflowRun.id, retentionWarningText(path, why));
}

/**
 * After the completion write: remove a worktree its disposition releases, or warn of one kept.
 * Removing it is cleanup of terminal data, so a refusal or failure leaves it in place and the
 * run completed, and the run's output says what was kept.
 */
export async function settleWorktree(
  ctx: RetentionContext,
  { path, disposition, release }: CompletedWorktree
): Promise<void> {
  const log = { workflowRunId: ctx.workflowRun.id, path };
  if (disposition.disposition === 'release') {
    try {
      await release();
      getLog().info(log, 'workflow.completed_worktree_released');
    } catch (err) {
      getLog().warn({ ...log, err }, 'workflow.completed_worktree_release_failed');
      const why = `removing it failed (${(err as Error).message})`;
      await logNotice(ctx.logDir, ctx.workflowRun.id, retentionWarningText(path, why));
      await sendRetentionWarning(ctx, path, why);
    }
    return;
  }
  const why = wouldBeLost(disposition);
  if (why) await sendRetentionWarning(ctx, path, why);
}
