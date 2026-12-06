import { z } from 'zod';
import {
  PR_PUSH_GIT_TIMEOUT_MS,
  type ForgeError,
  type ForgeMutationRequest,
  type ForgePrRecord,
  type ForgeResponse,
} from '@archon/forge/operations';
import type { RepoRef } from '@archon/forge';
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

type PushPreflight = { ok: true; head: RepoRef } | { ok: false; error: ForgeError };

/**
 * The one owner of the refusal rules that read a pull request's head: what the caller asked for,
 * what the forge reports now, and whether this credential may write there. The preflight path and
 * the fresh read after an explicit rejection both call it, so one rule cannot drift between them.
 */
async function pushPreflight(
  request: PushRequest,
  fetchImpl: Fetch,
  token: string,
  pr: ForgePrRecord
): Promise<PushPreflight> {
  if (pr.head_revision !== request.expectedHead)
    return {
      ok: false,
      error: { kind: 'head_moved', message: 'The pull request head moved from expectedHead' },
    };
  if (!pr.head_repo)
    return {
      ok: false,
      error: {
        kind: 'head_branch_deleted',
        message: 'The pull request head repository was deleted',
      },
    };
  const head = pr.head_repo;
  const fork = head.path.toLowerCase() !== request.ref.repo.path.toLowerCase();
  if (fork && pr.maintainer_can_modify !== true)
    return {
      ok: false,
      error: {
        kind: 'maintainer_edits_disabled',
        message: 'The fork does not allow maintainer edits',
      },
    };
  const repository = await readRepository(fetchImpl, token, head);
  if (
    repository.permissions?.push === false &&
    (!fork ||
      (await readRepository(fetchImpl, token, request.ref.repo)).permissions?.push === false)
  )
    return {
      ok: false,
      error: {
        kind: 'authorization',
        message: 'The token has no permission to push to the PR head',
      },
    };
  const { root, path } = location(head);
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
      return {
        ok: false,
        error: { kind: 'head_branch_deleted', message: 'The pull request head branch was deleted' },
      };
    throw cause;
  }
  if (branch.ref !== `refs/heads/${pr.head}`)
    return {
      ok: false,
      error: { kind: 'invalid_response', message: 'GitHub returned a different head branch' },
    };
  return branch.object.sha === request.expectedHead
    ? { ok: true, head }
    : {
        ok: false,
        error: { kind: 'head_moved', message: 'The head branch moved from expectedHead' },
      };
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

/**
 * Where the checkout's Git configuration would send a push to `url`, when a `insteadOf` or
 * `pushInsteadOf` rule applies to it. Git rewrites the destination it is given, so a rule can
 * publish to a repository the forge never selected. `git config --get-regexp` exits 1 when no
 * key matches, which is the ordinary case of a checkout that rewrites nothing.
 */
/**
 * A destination without its userinfo. A rewrite rule's base may carry credentials, and the
 * refusal names the destination the rules would have used, so the diagnostic keeps the host and
 * path and drops whatever the rule put in front of them.
 */
function withoutUserinfo(destination: string): string {
  const scheme = destination.indexOf('://');
  if (scheme < 0) return destination;
  const authorityStart = scheme + 3;
  const authorityEnd = destination.indexOf('/', authorityStart);
  const at = destination.lastIndexOf('@', authorityEnd < 0 ? destination.length : authorityEnd);
  return at < authorityStart
    ? destination
    : `${destination.slice(0, authorityStart)}${destination.slice(at + 1)}`;
}

async function rewrittenDestinations(checkout: string, url: string): Promise<string[]> {
  let stdout: string;
  try {
    ({ stdout } = await execFileAsync(
      'git',
      [
        '-C',
        checkout,
        'config',
        '--null',
        '--get-regexp',
        '^url\\..*\\.(insteadOf|pushInsteadOf)$',
      ],
      { timeout: 10000 }
    ));
  } catch (cause) {
    if (cause instanceof GitFailure && cause.code === 1) return [];
    throw cause;
  }
  const destinations: string[] = [];
  for (const entry of stdout.split('\0')) {
    const separator = entry.indexOf('\n');
    if (separator < 0) continue;
    const prefix = entry.slice(separator + 1);
    if (!url.startsWith(prefix)) continue;
    const base = entry.slice(0, separator).replace(/^url\.|\.(?:insteadOf|pushInsteadOf)$/gi, '');
    const destination = `${base}${url.slice(prefix.length)}`;
    if (destination === url) continue;
    const shown = withoutUserinfo(destination);
    if (!destinations.includes(shown)) destinations.push(shown);
  }
  return destinations;
}

async function rejectedPush(
  request: PushRequest,
  fetchImpl: Fetch,
  token: string,
  evidence: ForgeError
): Promise<ForgeResponse> {
  try {
    const pr = prRecord(request.ref.repo, await readPull(fetchImpl, token, request.ref));
    const preflight = await pushPreflight(request, fetchImpl, token, pr);
    return refused(
      request,
      !preflight.ok
        ? { ...preflight.error, message: `${preflight.error.message}\n${evidence.message}` }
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
  const preflight = await pushPreflight(request, fetchImpl, token, before);
  if (!preflight.ok) return refused(request, preflight.error, before);
  const { head } = preflight;
  const { path } = location(head);
  const url = new URL(`https://${head.host}/${path}.git`);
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
    const rewritten = await rewrittenDestinations(request.checkout, url.href);
    if (rewritten.length > 0)
      return refused(
        request,
        {
          kind: 'invalid_request',
          message: `The checkout's Git URL rewrite rules would send this push to ${rewritten.join(', ')} instead of ${url.href}`,
        },
        before
      );
  } catch (cause) {
    return refused(request, { ...pushError(cause, token), kind: 'invalid_request' }, before);
  }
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
        // The forge credential reaches this process through the environment, and a hook would
        // inherit it, so this one push runs no hooks at all.
        '-c',
        'core.hooksPath=',
        'push',
        '--porcelain',
        '--no-follow-tags',
        // Ambient submodule recursion would publish a submodule commit to its own remote before
        // this head is even accepted.
        '--recurse-submodules=no',
        url.href,
        refspec,
      ],
      { env, timeout: PR_PUSH_GIT_TIMEOUT_MS }
    );
  } catch (cause) {
    const evidence = pushError(cause, token);
    return targetRejected(cause, refspec)
      ? rejectedPush(request, fetchImpl, token, evidence)
      : unknown(request, evidence);
  }
  submit('acknowledged');
  const leaveBehind = `commit ${request.commit} may remain on ${head.path}:${before.head}`;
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
