import { RunActionForbiddenError, type RunActor } from '../../operations/run-authorization';
import {
  AbandonRefusedError,
  describeReleasedWorktrees,
  type AbandonConversationRunsResult,
  type WorkflowOperations,
} from '../../operations/workflow-operations';
import type { CommandReply, Conversation } from '../../types';
import * as db from '../../db/conversations';
import * as sessionDb from '../../db/sessions';
import { safeDeactivateSession } from '../../state/session-transitions';
import {
  failureReply,
  formatPublicFailure,
  joinReplies,
  publicFailureLine,
  type ReplyText,
} from '../../utils/public-message';
import { getLog } from './log';

/**
 * `/reset` is an explicit "start fresh" intent, and deactivating the AI
 * session alone does not deliver it: the execution binding (cwd +
 * isolation env) survives, and so does every resumable run, so the next
 * message can continue an old run on an old worktree instead of starting
 * over. This clears all three, or nothing when
 * `abandonResumableRunsForConversation` refuses: a run's executor may still
 * drive it, it has a pending or running sub-run, its sub-runs could not be
 * read, or the runs changed during the check.
 *
 * `codebase_id` is deliberately PRESERVED. The resulting row —
 * {codebase_id: <kept>, cwd: null, isolation_env_id: null} — is byte-for-
 * byte what /setproject already writes, so this is a well-trodden state,
 * not a novel one. Detaching the project is /detach-project's job.
 */
export async function handleResetCommand(
  conversation: Conversation,
  actor: RunActor,
  operations: WorkflowOperations
): Promise<CommandReply> {
  let abandonedRuns: AbandonConversationRunsResult;
  try {
    abandonedRuns = await operations.abandonResumableRunsForConversation(conversation.id, actor);
  } catch (error) {
    const err = error as Error;
    if (error instanceof RunActionForbiddenError) return { success: false, message: error.message };
    // Nothing changed, and the refusal says why.
    if (error instanceof AbandonRefusedError) {
      getLog().info(
        { err, conversationId: conversation.id, reason: error.reason },
        'cmd.reset_refused'
      );
      return {
        success: false,
        message: error.message,
        publicMessage: formatPublicFailure(error, 'Reset refused; no run was changed.'),
      };
    }
    getLog().error({ err, conversationId: conversation.id }, 'cmd.reset_abandon_failed');
    return { success: false, ...failureReply(err, 'Could not reset conversation') };
  }
  const session = await clearActiveSession(conversation.id);
  const bindingError = await clearWorkspaceBinding(conversation.id);
  if (abandonedRuns.cleanupWarnings) {
    getLog().warn(
      { conversationId: conversation.id, warnings: abandonedRuns.cleanupWarnings },
      'cmd.reset_cleanup_warnings'
    );
  }
  return resetResult(abandonedRuns, session, bindingError);
}

async function clearActiveSession(
  conversationId: string
): Promise<{ hadActiveSession: boolean; error: Error | null }> {
  let hadActiveSession = false;
  try {
    const session = await sessionDb.getActiveSession(conversationId);
    hadActiveSession = session !== null;
    if (session) {
      await safeDeactivateSession(session.id, 'reset');
    }
  } catch (error) {
    const err = error as Error;
    getLog().error({ err, conversationId }, 'cmd.reset_clear_session_failed');
    return { hadActiveSession, error: err };
  }
  return { hadActiveSession, error: null };
}

async function clearWorkspaceBinding(conversationId: string): Promise<Error | null> {
  try {
    await db.updateConversation(conversationId, { cwd: null, isolation_env_id: null });
  } catch (error) {
    const err = error as Error;
    getLog().error({ err, conversationId }, 'cmd.reset_clear_binding_failed');
    return err;
  }
  return null;
}

function resetResult(
  {
    abandoned,
    cleanupWarnings,
    releasedWorktrees,
    blockedParentRunId,
  }: AbandonConversationRunsResult,
  session: { hadActiveSession: boolean; error: Error | null },
  bindingError: Error | null
): CommandReply {
  const parts: ReplyText[] = [
    session.error !== null
      ? failureReply(session.error, 'Could not clear the AI session')
      : { message: session.hadActiveSession ? 'Session cleared.' : 'No active session.' },
    bindingError === null
      ? { message: 'Cleared workspace binding (worktree + isolation env).' }
      : failureReply(bindingError, 'Could not clear the workspace binding'),
  ];
  if (cleanupWarnings?.length) {
    parts.push({
      message: cleanupWarnings.map(warning => `⚠️ ${warning}`).join(' '),
      publicMessage: publicFailureLine('Some cleanup after the abandoned runs did not finish.'),
    });
  }
  if (abandoned > 0) parts.push({ message: `Abandoned ${String(abandoned)} resumable run(s).` });
  parts.push(...describeReleasedWorktrees(releasedWorktrees));
  if (blockedParentRunId !== null) {
    parts.push({
      message: `⚠️ Parent run ${blockedParentRunId} was blocked on an abandoned sub-run and stays paused. Resume it so it reads this sub-run's outcome, or abandon it too.`,
    });
  }

  const resetComplete =
    session.error === null && bindingError === null && blockedParentRunId === null;
  parts.push({
    message: resetComplete
      ? 'Project attachment preserved — next message starts fresh.'
      : 'Project attachment preserved. Reset is incomplete — retry /reset before sending the next message.',
  });

  return { success: resetComplete, ...joinReplies(parts) };
}
