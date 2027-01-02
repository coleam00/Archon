/** Pushing a commit to a pull request's head, in whichever repository GitHub says it is. */

import { z } from 'zod';
import {
  PR_PUSH_TIMEOUT_MS,
  type ForgeError,
  type ForgeMutationRequest,
  type ForgePrRecord,
  type ForgeResponse,
} from '@archon/forge/operations';
import { sameRepo, type RepoRef } from '@archon/forge';
import { GitHubError, githubRequest, type Fetch } from '@archon/core/github-auth/github-client';
import { githubTokenCredentials } from '@archon/git';
import { pushCommit } from '@archon/git/push-commit';
import { githubErrorDetail, location, readRepository, type Sleep } from './api';
import { applied, refused, unknown, unverified } from './mutation-outcome';
import { prRecord, readPull } from './pull-requests';
import { readUntil } from './read-back';

type PushRequest = Extract<ForgeMutationRequest, { op: 'pr.push' }>;

const branchSchema = z.object({ object: z.object({ sha: z.string().min(1) }) });

/** The commit `branch` is at, or null when the repository has no such branch. */
async function readBranch(
  fetchImpl: Fetch,
  token: string,
  repo: RepoRef,
  branch: string
): Promise<string | null> {
  const { root, path } = location(repo);
  const name = branch.split('/').map(encodeURIComponent).join('/');
  try {
    return branchSchema.parse(
      await githubRequest(fetchImpl, token, `${root}/repos/${path}/git/ref/heads/${name}`)
    ).object.sha;
  } catch (cause) {
    if (cause instanceof GitHubError && cause.detail.kind === 'not_found') return null;
    throw cause;
  }
}

/** Where a push would go, `landed` when the commit is there already, or why it cannot go there. */
type PushTarget = { pr: ForgePrRecord } & (
  | { refusal: ForgeError }
  | { refusal?: undefined; head: RepoRef; landed: boolean }
);

/**
 * The one owner of whether, and where, a pull request's head can be pushed. It runs before the
 * push, and again after a refused one to say what GitHub refused it for.
 */
async function readTarget(
  request: PushRequest,
  fetchImpl: Fetch,
  token: string
): Promise<PushTarget> {
  const { ref, commit, expectedHead } = request;
  const pull = await readPull(fetchImpl, token, ref);
  const pr = prRecord(ref.repo, pull);
  const no = (kind: ForgeError['kind'], message: string): PushTarget => ({
    pr,
    refusal: { kind, message },
  });
  const head = pr.head_repo;
  if (!head) return no('head_branch_deleted', 'The repository of the pull request head is gone');
  // Before the state: GitHub closes a pull request whose head branch is deleted. And the branch
  // itself, not the head in the pull request's record, which GitHub updates later.
  const at = await readBranch(fetchImpl, token, head, pr.head);
  if (at === null)
    return no('head_branch_deleted', `${head.path} no longer has the branch ${pr.head}`);
  if (pr.state !== 'open') return no('conflict', `The pull request is ${pr.state}`);
  if (at === commit) return { pr, head, landed: true };
  if (at !== expectedHead)
    return no('head_moved', `${head.path}:${pr.head} is at ${at}, not at ${expectedHead}`);

  const fork = !sameRepo(head, { ...head, path: pull.base.repo.full_name });
  const { pushes } = await readRepository(fetchImpl, token, head);
  if (fork && pushes !== true) {
    if (pr.maintainer_can_modify !== true)
      return pull.head.repo?.owner?.type === 'Organization'
        ? no(
            'organization_fork',
            `${head.path} belongs to an organization, and GitHub offers no maintainer edits there`
          )
        : no('maintainer_edits_disabled', `${head.path} does not allow edits by maintainers`);
    // Maintainer edits let in whoever can push to the base repository.
    if ((await readRepository(fetchImpl, token, ref.repo)).pushes === false)
      return no('authorization', `The token may not push to ${ref.repo.path}`);
  } else if (pushes === false) return no('authorization', `The token may not push to ${head.path}`);
  return { pr, head, landed: false };
}

/** One `pr.push` in progress. `fetchImpl` ends with `signal`, as every other step does. */
interface PushCall {
  request: PushRequest;
  fetchImpl: Fetch;
  token: string;
  sleep: Sleep;
  signal: AbortSignal;
}

/** Once the deadline passed, it is why a step failed, whatever the step itself reports. */
function timely(signal: AbortSignal, error: ForgeError): ForgeError {
  return signal.aborted
    ? { kind: 'timeout', message: `pr.push ran out of time: ${error.message}` }
    : error;
}

/** Sends the commit, once. Undefined when it was accepted; otherwise the failure to answer. */
async function send(
  { request, fetchImpl, token, signal }: PushCall,
  head: RepoRef,
  pr: ForgePrRecord
): Promise<ForgeResponse | undefined> {
  const { checkout, commit } = request;
  const push = await pushCommit({
    checkout,
    commit,
    url: new URL(location(head).gitUrl),
    branch: pr.head,
    credentials: githubTokenCredentials(token),
    signal,
  });
  if (push.status === 'pushed') return undefined;
  const exitCode = push.exitCode === undefined ? {} : { exitCode: push.exitCode };
  const failed = (kind: ForgeError['kind'], note = ''): ForgeError =>
    timely(signal, { kind, message: `${push.evidence}${note}`, ...exitCode });
  if (push.status === 'unknown') return unknown(request, failed('process_failed'));
  if (push.reason === 'no_commit') {
    const message = `${checkout} does not have the commit ${commit}`;
    return refused(request, { kind: 'invalid_request', message }, pr);
  }
  const kind = push.reason === 'rejected' ? 'conflict' : 'process_failed';
  // The refusal stands whatever this read says; it only finds the reason a caller can act on.
  let now: PushTarget;
  try {
    now = await readTarget(request, fetchImpl, token);
  } catch (cause) {
    const note = `\nThe reason could not be read: ${githubErrorDetail(cause).message}`;
    return refused(request, failed(kind, note), pr);
  }
  if (!now.refusal) return refused(request, failed(kind), now.pr);
  const message = `${now.refusal.message}\n${push.evidence}`;
  return refused(request, { ...now.refusal, message }, now.pr);
}

/** `applied` only once the open pull request itself is at the commit. */
async function readBack(
  { request, fetchImpl, token, sleep, signal }: PushCall,
  changed: boolean,
  leaveBehind: string
): Promise<ForgeResponse> {
  const { ref, commit } = request;
  let pr: ForgePrRecord;
  try {
    pr = await readUntil(
      async () => prRecord(ref.repo, await readPull(fetchImpl, token, ref)),
      observed => observed.head_revision === commit || observed.state !== 'open',
      ms => sleep(ms, signal)
    );
  } catch (cause) {
    return unverified(request, timely(signal, githubErrorDetail(cause)), leaveBehind);
  }
  return pr.state === 'open' && pr.head_revision === commit
    ? applied(request, { changed, pr })
    : unverified(request, 'The pull request did not read back at the commit', leaveBehind, { pr });
}

/**
 * One push between a check and a read-back, all under `signal`. When it aborts, the error is
 * `timeout` and the outcome still says how far the push got.
 */
export async function pushPullRequest(
  request: PushRequest,
  fetchImpl: Fetch,
  token: string,
  sleep: Sleep,
  signal: AbortSignal = AbortSignal.timeout(PR_PUSH_TIMEOUT_MS)
): Promise<ForgeResponse> {
  const bounded: Fetch = (input, init) => fetchImpl(input, { ...init, signal });
  const call: PushCall = { request, fetchImpl: bounded, token, sleep, signal };
  let target: PushTarget;
  try {
    target = await readTarget(request, bounded, token);
  } catch (cause) {
    return refused(request, timely(signal, githubErrorDetail(cause)));
  }
  if (target.refusal) return refused(request, target.refusal, target.pr);
  const { head, landed, pr } = target;
  const failure = landed ? undefined : await send(call, head, pr);
  return (
    failure ??
    (await readBack(call, !landed, `${head.path}:${pr.head} may be at ${request.commit}`))
  );
}
