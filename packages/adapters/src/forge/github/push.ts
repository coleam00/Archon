import { z } from 'zod';
import type {
  ForgeError,
  ForgeMutationRequest,
  ForgePrRecord,
  ForgeResponse,
} from '@archon/forge/operations';
import { execFileAsync, GitFailure, validateBranchName } from '@archon/git';
import {
  gitCredentialOptions,
  githubTokenCredentials,
  sanitizeGitError,
} from '@archon/git/credentials';
import {
  GitHubError,
  githubErrorDetail,
  githubRequest,
  location,
  readRepository,
  type Fetch,
} from './api';
import { applied, refused, unknown, unreadable, unverified, type Submit } from './mutation-outcome';
import { prRecord, readPull } from './pull-requests';

type PushRequest = Extract<ForgeMutationRequest, { op: 'pr.push' }>;
const branchSchema = z.object({
  ref: z.string(),
  object: z.object({ type: z.literal('commit'), sha: z.string().min(1) }),
});

async function pushRefusal(
  request: PushRequest,
  fetchImpl: Fetch,
  token: string,
  pr: ForgePrRecord
): Promise<ForgeError | undefined> {
  if (pr.head_revision !== request.expectedHead)
    return { kind: 'head_moved', message: 'The pull request head moved from expectedHead' };
  if (!pr.head_repo)
    return { kind: 'head_branch_deleted', message: 'The pull request head repository was deleted' };
  const fork = pr.head_repo.path.toLowerCase() !== request.ref.repo.path.toLowerCase();
  if (fork && pr.maintainer_can_modify !== true)
    return {
      kind: 'maintainer_edits_disabled',
      message: 'The fork does not allow maintainer edits',
    };
  const head = await readRepository(fetchImpl, token, pr.head_repo);
  if (
    head.permissions?.push === false &&
    (!fork ||
      (await readRepository(fetchImpl, token, request.ref.repo)).permissions?.push === false)
  )
    return { kind: 'authorization', message: 'The token has no permission to push to the PR head' };
  const { root, path } = location(pr.head_repo);
  let branch: z.infer<typeof branchSchema>;
  try {
    branch = branchSchema.parse(
      await githubRequest(
        fetchImpl,
        token,
        `${root}/repos/${path}/git/ref/heads/${encodeURIComponent(pr.head)}`
      )
    );
  } catch (cause) {
    if (cause instanceof GitHubError && cause.detail.kind === 'not_found')
      return { kind: 'head_branch_deleted', message: 'The pull request head branch was deleted' };
    throw cause;
  }
  if (branch.ref !== `refs/heads/${pr.head}`)
    return { kind: 'invalid_response', message: 'GitHub returned a different head branch' };
  return branch.object.sha === request.expectedHead
    ? undefined
    : { kind: 'head_moved', message: 'The head branch moved from expectedHead' };
}

function pushError(cause: unknown, token: string): ForgeError {
  return {
    kind: cause instanceof GitFailure && cause.kind === 'timeout' ? 'timeout' : 'process_failed',
    message: sanitizeGitError(cause, githubTokenCredentials(token)),
    ...(cause instanceof GitFailure && typeof cause.code === 'number'
      ? { exitCode: cause.code }
      : {}),
  };
}

function targetRejected(cause: unknown, refspec: string): boolean {
  if (!(cause instanceof GitFailure)) return false;
  return (cause.stdout ?? '').split('\n').some(line => {
    const [flag, target, summary] = line.split('\t');
    const status = summary?.split(' (', 1)[0];
    return (
      flag === '!' &&
      target === refspec &&
      (status === '[rejected]' || status === '[remote rejected]')
    );
  });
}

async function rejectedPush(
  request: PushRequest,
  fetchImpl: Fetch,
  token: string,
  evidence: ForgeError
): Promise<ForgeResponse> {
  try {
    const pr = prRecord(request.ref.repo, await readPull(fetchImpl, token, request.ref));
    const error = await pushRefusal(request, fetchImpl, token, pr);
    return refused(
      request,
      error
        ? { ...error, message: `${error.message}\n${evidence.message}` }
        : { ...evidence, kind: 'conflict' },
      pr
    );
  } catch (cause) {
    const error = githubErrorDetail(cause);
    return refused(request, { ...error, message: `${error.message}\n${evidence.message}` });
  }
}

export async function pushPullRequest(
  request: PushRequest,
  fetchImpl: Fetch,
  token: string,
  submit: Submit
): Promise<ForgeResponse> {
  const before = prRecord(request.ref.repo, await readPull(fetchImpl, token, request.ref));
  if (before.head_revision === request.commit)
    return applied(request, { changed: false, pr: before });
  if (before.head_revision !== request.expectedHead)
    return refused(
      request,
      { kind: 'head_moved', message: 'The pull request head moved from expectedHead' },
      before
    );
  if (!before.head_repo)
    return refused(
      request,
      { kind: 'head_branch_deleted', message: 'The pull request head repository was deleted' },
      before
    );
  try {
    await validateBranchName(before.head);
    const local = await execFileAsync(
      'git',
      [
        '-C',
        request.checkout,
        'rev-parse',
        '--verify',
        '--end-of-options',
        `${request.commit}^{commit}`,
      ],
      { timeout: 10000 }
    );
    if (local.stdout.trim() !== request.commit)
      return refused(
        request,
        { kind: 'invalid_request', message: 'commit must identify a local commit object' },
        before
      );
  } catch (cause) {
    return refused(request, { ...pushError(cause, token), kind: 'invalid_request' }, before);
  }
  const error = await pushRefusal(request, fetchImpl, token, before);
  if (error) return refused(request, error, before);
  const { path } = location(before.head_repo);
  const url = new URL(`https://${before.head_repo.host}/${path}.git`);
  const { args, env } = gitCredentialOptions(url, githubTokenCredentials(token));
  const refspec = `${request.commit}:refs/heads/${before.head}`;
  submit('submitted');
  try {
    await execFileAsync(
      'git',
      [
        '-C',
        request.checkout,
        ...args,
        'push',
        '--porcelain',
        '--no-follow-tags',
        url.href,
        refspec,
      ],
      { env, timeout: 60000 }
    );
  } catch (cause) {
    const evidence = pushError(cause, token);
    return targetRejected(cause, refspec)
      ? rejectedPush(request, fetchImpl, token, evidence)
      : unknown(request, evidence);
  }
  submit('acknowledged');
  const leaveBehind = `commit ${request.commit} may remain on ${before.head_repo.path}:${before.head}`;
  let after: ForgePrRecord;
  try {
    after = prRecord(request.ref.repo, await readPull(fetchImpl, token, request.ref));
  } catch (cause) {
    return unreadable(request, 'Pushed pull request could not be read back', cause, leaveBehind);
  }
  return after.head_revision === request.commit
    ? applied(request, { changed: true, pr: after })
    : unverified(request, 'Pushed pull request head did not match commit', leaveBehind, {
        pr: after,
      });
}
