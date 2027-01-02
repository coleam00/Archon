/**
 * GitHub's work-item and pull-request lifecycle operations.
 *
 * Lifecycle mutations submit at most one write; check reruns submit one per run.
 * Each write is read back before claiming success; the read-backs of a check rerun, a draft
 * transition, a merge and a push repeat for a short bounded time, because GitHub reports them late.
 * The outcome is decided by how far the write got: nothing submitted is a refusal, a
 * submitted request whose answer was lost is unknown, and an acknowledged write whose
 * read-back does not agree is a verification failure carrying what may remain on the forge.
 */

import type { ForgeMutationRequest, ForgeResponse } from '@archon/forge/operations';
import { GitHubError, type Fetch } from '@archon/core/github-auth/github-client';
import { githubErrorDetail, type Sleep } from './api';
import { handleGithubChecksRerun } from './checks-rerun';
import { refused, unknown, unreadable, type Submit } from './mutation-outcome';
import {
  closePullRequest,
  createPullRequest,
  editPullRequest,
  setDraftState,
} from './pull-requests';
import { mergePullRequest } from './merge';
import { pushPullRequest } from './push';
import { upsertComment } from './comments';
import { replyOnThread, resolveThread } from './review-threads';
import { submitReview } from './reviews';
import { putAttachment } from './attachments';
import { addAssignee, removeAssignee } from './assignees';
import {
  addLabel,
  closeWorkItem,
  createWorkItem,
  editWorkItemBody,
  ensureLabel,
  removeLabel,
  setLabels,
} from './workitems';

export async function handleGithubMutation(
  request: ForgeMutationRequest,
  fetchImpl: Fetch,
  token: string,
  sleep: Sleep,
  pushDeadline?: AbortSignal
): Promise<ForgeResponse> {
  if (request.op === 'checks.rerun')
    return handleGithubChecksRerun(request, fetchImpl, token, sleep);
  if (request.op === 'pr.push')
    return pushPullRequest(request, fetchImpl, token, sleep, pushDeadline);
  const progress: { phase: 'not_submitted' | 'submitted' | 'acknowledged' } = {
    phase: 'not_submitted',
  };
  const submit: Submit = next => {
    progress.phase = next;
  };
  try {
    switch (request.op) {
      case 'workitem.create':
        return await createWorkItem(request, fetchImpl, token, submit);
      case 'workitem.labels.set':
        return await setLabels(request, fetchImpl, token, submit);
      case 'workitem.label.add':
        return await addLabel(request, fetchImpl, token, submit);
      case 'workitem.label.remove':
        return await removeLabel(request, fetchImpl, token, submit);
      case 'workitem.assignee.add':
        return await addAssignee(request, fetchImpl, token, submit);
      case 'workitem.assignee.remove':
        return await removeAssignee(request, fetchImpl, token, submit);
      case 'repo.label.ensure':
        return await ensureLabel(request, fetchImpl, token, submit);
      case 'pr.merge':
        return await mergePullRequest(request, fetchImpl, token, submit, sleep);
      case 'pr.create':
        return await createPullRequest(request, fetchImpl, token, submit);
      case 'pr.edit':
        return await editPullRequest(request, fetchImpl, token, submit, sleep);
      case 'pr.ready':
      case 'pr.draft':
        return await setDraftState(request, fetchImpl, token, submit, sleep);
      case 'pr.close':
        return await closePullRequest(request, fetchImpl, token, submit);
      case 'comment.upsert':
      case 'workitem.comment.upsert':
        return await upsertComment(request, fetchImpl, token, submit);
      case 'workitem.close':
        return await closeWorkItem(request, fetchImpl, token, submit);
      case 'workitem.edit-body':
        return await editWorkItemBody(request, fetchImpl, token, submit);
      case 'pr.thread.reply':
        return await replyOnThread(request, fetchImpl, token, submit);
      case 'pr.thread.resolve':
        return await resolveThread(request, fetchImpl, token, submit);
      case 'pr.review.submit':
        return await submitReview(request, fetchImpl, token, submit);
      case 'attachment.put':
        return await putAttachment(request, fetchImpl, token, submit);
    }
  } catch (cause) {
    // An acknowledged write whose read-back has no catch of its own lands here.
    if (progress.phase === 'acknowledged')
      return unreadable(
        request,
        'The acknowledged write could not be confirmed',
        cause,
        'the acknowledged write may remain'
      );
    const error = githubErrorDetail(cause);
    if (
      progress.phase === 'submitted' &&
      !(cause instanceof GitHubError && cause.definitiveRefusal)
    )
      return unknown(request, error);
    return refused(request, error);
  }
}
