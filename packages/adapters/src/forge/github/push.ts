import { z } from 'zod';
import {
  PR_PUSH_AFTERMATH_TIMEOUT_MS,
  PR_PUSH_LOCAL_READ_TIMEOUT_MS,
  PR_PUSH_GIT_TIMEOUT_MS,
  PR_PUSH_PREFLIGHT_TIMEOUT_MS,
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
 * The bounds each phase of reads runs under. The host deadline has to contain the full Git write,
 * so no phase of unbounded reads may spend the time that write was promised.
 */
export interface PushBudgets {
  preflightMs: number;
  aftermathMs: number;
  localReadMs: number;
}

const DEFAULT_BUDGETS: PushBudgets = {
  preflightMs: PR_PUSH_PREFLIGHT_TIMEOUT_MS,
  aftermathMs: PR_PUSH_AFTERMATH_TIMEOUT_MS,
  localReadMs: PR_PUSH_LOCAL_READ_TIMEOUT_MS,
};

/**
 * A read that answers before its phase's deadline, or fails the operation. The deadline cancels
 * the read as it fires, because the plugin process exits only once its event loop drains: a
 * request that outlives the answer keeps the host waiting for a process that already answered.
 */
async function boundedUntil<T>(
  phase: string,
  deadline: number,
  fetchImpl: Fetch,
  read: (bounded: Fetch) => Promise<T>
): Promise<T> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => {
        reject(new GitHubError({ kind: 'unavailable', message: `${phase} timed out` }));
        controller.abort();
      },
      Math.max(0, deadline - Date.now())
    );
  });
  try {
    return await Promise.race([
      read((input, init) => fetchImpl(input, { ...init, signal: controller.signal })),
      expired,
    ]);
  } finally {
    clearTimeout(timer);
  }
}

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

async function rewrittenDestinations(
  checkout: string,
  url: string,
  timeoutMs: number
): Promise<string[]> {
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
      { timeout: timeoutMs }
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
  evidence: ForgeError,
  deadline: number
): Promise<ForgeResponse> {
  try {
    const classified = await boundedUntil(
      'The GitHub reads that classify a rejected push',
      deadline,
      fetchImpl,
      async bounded => {
        const pr = prRecord(request.ref.repo, await readPull(bounded, token, request.ref));
        return { pr, preflight: await pushPreflight(request, bounded, token, pr) };
      }
    );
    return refused(
      request,
      !classified.preflight.ok
        ? {
            ...classified.preflight.error,
            message: `${classified.preflight.error.message}\n${evidence.message}`,
          }
        : { ...evidence, kind: 'conflict' },
      classified.pr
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
  submit: Submit,
  budgets: PushBudgets = DEFAULT_BUDGETS
): Promise<ForgeResponse> {
  const preflightDeadline = Date.now() + budgets.preflightMs;
  const before = await boundedUntil(
    'The GitHub reads before the push',
    preflightDeadline,
    fetchImpl,
    bounded => readPull(bounded, token, request.ref).then(pull => prRecord(request.ref.repo, pull))
  );
  if (before.head_revision === request.commit)
    return applied(request, { changed: false, pr: before });
  const preflight = await boundedUntil(
    'The GitHub reads before the push',
    preflightDeadline,
    fetchImpl,
    bounded => pushPreflight(request, bounded, token, before)
  );
  if (!preflight.ok) return refused(request, preflight.error, before);
  const { head } = preflight;
  const { path } = location(head);
  const url = new URL(`https://${head.host}/${path}.git`);
  let object: string;
  try {
    await validateBranchName(before.head, budgets.localReadMs);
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
      { timeout: budgets.localReadMs }
    );
    object = local.stdout.trim();
    if (object !== request.commit)
      return refused(
        request,
        { kind: 'invalid_request', message: 'commit must identify a local commit object' },
        before
      );
    const rewritten = await rewrittenDestinations(request.checkout, url.href, budgets.localReadMs);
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
  // A bare object id is not the commit this operation validated: a local ref named after it wins
  // the push's own resolution and publishes a commit the preflight never read.
  const refspec = `${object}^{commit}:refs/heads/${before.head}`;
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
        // A checkout configured to sign pushes would launch its signer with that same environment.
        '-c',
        'push.gpgSign=false',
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
      ? rejectedPush(request, fetchImpl, token, evidence, Date.now() + budgets.aftermathMs)
      : unknown(request, evidence);
  }
  submit('acknowledged');
  const leaveBehind = `commit ${request.commit} may remain on ${head.path}:${before.head}`;
  let after: ForgePrRecord;
  try {
    after = await boundedUntil(
      'The GitHub read-back after the push',
      Date.now() + budgets.aftermathMs,
      fetchImpl,
      bounded =>
        readPull(bounded, token, request.ref).then(pull => prRecord(request.ref.repo, pull))
    );
  } catch (cause) {
    return unreadable(request, 'Pushed pull request could not be read back', cause, leaveBehind);
  }
  return after.head_revision === request.commit
    ? applied(request, { changed: true, pr: after })
    : unverified(request, 'Pushed pull request head did not match commit', leaveBehind, {
        pr: after,
      });
}
