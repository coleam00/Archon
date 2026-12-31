/**
 * Operator-facing warning when a completed run keeps its worktree instead of removing it.
 */
import type { IWorkflowPlatform } from '../deps';
import { safeSendMessage } from '../platform-messages';
import type { WorktreeDisposition } from '../schemas/terminal-record';

/** What removing a kept checkout would lose, or undefined when keeping it needs no warning. */
export function wouldBeLost(
  disposition: Extract<WorktreeDisposition, { disposition: 'retained' }>
): string | undefined {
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
export function retentionWarningText(path: string, why: string): string {
  return `Kept worktree ${path}: ${why}. It stays listed by \`archon isolation list\`.`;
}

export async function sendRetentionWarning(
  ctx: { platform: IWorkflowPlatform; conversationId: string; workflowRun: { id: string } },
  path: string,
  why: string
): Promise<void> {
  await safeSendMessage(ctx.platform, ctx.conversationId, `⚠️ ${retentionWarningText(path, why)}`, {
    workflowId: ctx.workflowRun.id,
  });
}
