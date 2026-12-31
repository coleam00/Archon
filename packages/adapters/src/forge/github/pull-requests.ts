/** GitHub pull request reads and the create, edit, draft-state and close mutations. */

import { z } from 'zod';
import {
  contentDigest,
  forgePrRecordSchema,
  prTimestampsSchema,
  type ForgeMutationRequest,
  type ForgePrRecord,
  type ForgeRequest,
  type ForgeResponse,
} from '@archon/forge/operations';
import { sameRepo, type PrRef, type RepoRef } from '@archon/forge';
import { GitHubError, githubRequest, type Fetch } from '@archon/core/github-auth/github-client';
import {
  currentRepositoryPath,
  githubGraphql,
  githubPages,
  githubRepository,
  location,
  repositoryPath,
  type Sleep,
} from './api';
import { authorField, userSchema } from './actor';
import {
  applied,
  failure,
  refused,
  unknown,
  unreadable,
  unverified,
  type Submit,
} from './mutation-outcome';
import { readUntil } from './read-back';

const repoSchema = z.object({ full_name: z.string().min(1) });
const pullSchema = z.object({
  number: z.number().int().positive(),
  node_id: z.string().min(1),
  html_url: z.url(),
  title: z.string(),
  body: z.string().nullable(),
  state: z.enum(['open', 'closed']),
  draft: z.boolean(),
  merged: z.boolean().optional(),
  merge_commit_sha: z.string().nullable().optional(),
  maintainer_can_modify: z.boolean().nullable().optional(),
  user: userSchema.optional(),
  ...prTimestampsSchema.shape,
  head: z.object({ ref: z.string().min(1), sha: z.string().min(1), repo: repoSchema.nullable() }),
  base: z.object({ ref: z.string().min(1), sha: z.string().min(1) }),
});
type Pull = z.infer<typeof pullSchema>;
const draftStateResponseSchema = z.object({
  data: z.record(z.string(), z.object({ pullRequest: z.object({ id: z.string().min(1) }) })),
});

export async function readPull(fetchImpl: Fetch, token: string, ref: PrRef): Promise<Pull> {
  const { root, path } = location(ref.repo);
  return pullSchema.parse(
    await githubRequest(fetchImpl, token, `${root}/repos/${path}/pulls/${String(ref.number)}`)
  );
}

/** GitHub's lists leave out `merged`, which one pull request's own read has; both have the time. */
function isMerged(pull: Pull): boolean {
  return pull.merged ?? pull.merged_at !== null;
}

export function prRecord(repo: RepoRef, pull: Pull): ForgePrRecord {
  return forgePrRecordSchema.parse({
    schemaVersion: 1,
    repo,
    number: pull.number,
    url: pull.html_url,
    head: pull.head.ref,
    base: pull.base.ref,
    is_draft: pull.draft,
    state: isMerged(pull) ? 'merged' : pull.state,
    // A head branch lives in the same GitHub instance, so it inherits the host
    // and differs only in repository path.
    head_repo: pull.head.repo ? { ...repo, path: pull.head.repo.full_name } : null,
    head_revision: pull.head.sha,
    base_revision: pull.base.sha,
    maintainer_can_modify: pull.maintainer_can_modify ?? null,
  });
}

/**
 * The commit a pull request merged as, or null until GitHub shows it merged with one. Before
 * the merge GitHub's `merge_commit_sha` names a test merge, not a landing.
 */
export function mergeCommit(pull: Pull): string | null {
  return isMerged(pull) ? (pull.merge_commit_sha ?? null) : null;
}

/** Prove a fork head repository exists and is the one that was named. */
async function verifyRepository(fetchImpl: Fetch, token: string, repo: RepoRef): Promise<void> {
  const observed = await currentRepositoryPath(fetchImpl, token, repo);
  if (observed.toLowerCase() !== repo.path.toLowerCase()) {
    throw new GitHubError(
      {
        kind: 'invalid_response',
        message: 'GitHub repository read-back did not match the qualified repository',
      },
      true
    );
  }
}

export async function createPullRequest(
  request: Extract<ForgeMutationRequest, { op: 'pr.create' }>,
  fetchImpl: Fetch,
  token: string,
  submit: Submit
): Promise<ForgeResponse> {
  if (request.headRepo.host !== request.repo.host) {
    return refused(request, {
      kind: 'invalid_request',
      message: 'GitHub pull request head and base repositories must use the same host',
    });
  }
  const headRepository = repositoryPath(request.headRepo.path);
  if (!headRepository) {
    return refused(request, {
      kind: 'invalid_request',
      message: `Invalid GitHub head repository path: ${request.headRepo.path}`,
    });
  }
  const sameRepository = request.headRepo.path === request.repo.path;
  if (!sameRepository) await verifyRepository(fetchImpl, token, request.headRepo);
  const { root, path } = location(request.repo);
  submit('submitted');
  const raw = await githubRequest(
    fetchImpl,
    token,
    `${root}/repos/${path}/pulls`,
    {
      method: 'POST',
      body: JSON.stringify({
        head: sameRepository ? request.head : `${headRepository.owner}:${request.head}`,
        ...(sameRepository ? {} : { head_repo: headRepository.repo }),
        base: request.base,
        title: request.title,
        body: request.body,
        draft: request.draft,
      }),
    },
    () => {
      submit('acknowledged');
    }
  );
  let created: Pull;
  try {
    created = pullSchema.parse(raw);
  } catch {
    return unverified(
      request,
      'Created pull request response was malformed',
      'a pull request may exist'
    );
  }
  const leaveBehind = `pull request ${String(created.number)} may exist`;
  let observed: Pull;
  try {
    observed = await readPull(fetchImpl, token, { repo: request.repo, number: created.number });
  } catch (cause) {
    return unreadable(request, 'Created pull request could not be read back', cause, leaveBehind);
  }
  const pr = prRecord(request.repo, observed);
  if (
    observed.title !== request.title ||
    (observed.body ?? '') !== request.body ||
    pr.head !== request.head ||
    pr.head_revision !== request.headRevision ||
    pr.head_repo === null ||
    !sameRepo(pr.head_repo, request.headRepo) ||
    pr.base !== request.base ||
    pr.is_draft !== request.draft ||
    pr.state !== 'open'
  ) {
    return unverified(request, 'Created pull request did not match requested fields', leaveBehind, {
      pr,
    });
  }
  return applied(request, { changed: true, pr });
}

/** The receipt of an edit: the texts GitHub stores now, whichever of them the request named. */
function editReceipt(repo: RepoRef, pull: Pull) {
  return {
    pr: prRecord(repo, pull),
    titleDigest: contentDigest(pull.title),
    bodyDigest: contentDigest(pull.body ?? ''),
  };
}

export async function editPullRequest(
  request: Extract<ForgeMutationRequest, { op: 'pr.edit' }>,
  fetchImpl: Fetch,
  token: string,
  submit: Submit,
  sleep: Sleep
): Promise<ForgeResponse> {
  const { ref, headRevision, title, body } = request;
  // GitHub can report the previous head for a while after a push, and an edit often follows
  // one. A pull request that really is at another head looks the same until the wait ends.
  const before = await readUntil(
    () => readPull(fetchImpl, token, ref),
    pull => pull.head.sha === headRevision,
    sleep
  );
  // Checked before the texts are compared: a text for another head is stale even when it
  // equals the stored one. GitHub has no conditional edit, so the read-back checks again.
  if (before.head.sha !== headRevision) {
    return refused(
      request,
      {
        kind: 'conflict',
        message: `The pull request is at ${before.head.sha}, not at ${headRevision}, the head this edit was written for`,
      },
      prRecord(ref.repo, before)
    );
  }
  if (
    (title === undefined || before.title === title) &&
    (body === undefined || (before.body ?? '') === body)
  ) {
    return applied(request, { changed: false, ...editReceipt(ref.repo, before) });
  }
  const { root, path } = location(ref.repo);
  submit('submitted');
  await githubRequest(
    fetchImpl,
    token,
    `${root}/repos/${path}/pulls/${String(ref.number)}`,
    // JSON leaves out a text the request did not name, and GitHub keeps what is left out.
    { method: 'PATCH', body: JSON.stringify({ title, body }) },
    () => {
      submit('acknowledged');
    }
  );
  const leaveBehind = 'the pull request title or body may have changed';
  let after: Pull;
  try {
    after = await readPull(fetchImpl, token, ref);
  } catch (cause) {
    return unreadable(request, 'Updated pull request could not be read back', cause, leaveBehind);
  }
  const receipt = editReceipt(ref.repo, after);
  if (after.head.sha !== headRevision) {
    return unverified(
      request,
      `The pull request moved to ${after.head.sha} while it was edited for ${headRevision}`,
      leaveBehind,
      { pr: receipt.pr }
    );
  }
  if (title !== undefined && after.title !== title) {
    return unverified(
      request,
      'Updated pull request does not have the requested title',
      leaveBehind,
      { pr: receipt.pr }
    );
  }
  // A body may be stored other than as sent; the host says whether it is the requested one.
  return applied(request, { changed: true, ...receipt });
}

export async function setDraftState(
  request: Extract<ForgeMutationRequest, { op: 'pr.ready' | 'pr.draft' }>,
  fetchImpl: Fetch,
  token: string,
  submit: Submit,
  sleep: Sleep
): Promise<ForgeResponse> {
  const draft = request.op === 'pr.draft';
  const transition = draft ? 'converted to draft' : 'marked ready';
  const mutation = draft ? 'convertPullRequestToDraft' : 'markPullRequestReadyForReview';
  const before = await readPull(fetchImpl, token, request.ref);
  const beforeRecord = prRecord(request.ref.repo, before);
  if (beforeRecord.state === 'merged') {
    return refused(
      request,
      { kind: 'conflict', message: `A merged pull request cannot be ${transition}` },
      beforeRecord
    );
  }
  if (beforeRecord.state === 'closed') {
    return refused(
      request,
      { kind: 'conflict', message: `A closed pull request cannot be ${transition}` },
      beforeRecord
    );
  }
  if (beforeRecord.is_draft === draft)
    return applied(request, { changed: false, pr: beforeRecord });

  const { graphql } = location(request.ref.repo);
  submit('submitted');
  // GitHub exposes these draft transitions through GraphQL, not REST.
  const raw = await githubRequest(fetchImpl, token, graphql, {
    method: 'POST',
    body: JSON.stringify({
      query: `mutation($id:ID!){${mutation}(input:{pullRequestId:$id}){pullRequest{id}}}`,
      variables: { id: before.node_id },
    }),
  });
  const acknowledged = draftStateResponseSchema.safeParse(raw);
  // GraphQL answers 200 with an errors document, so an unacknowledged mutation
  // is a submitted write whose effect this call never learned.
  if (
    !acknowledged.success ||
    acknowledged.data.data[mutation]?.pullRequest.id !== before.node_id
  ) {
    return unknown(request, {
      kind: 'invalid_response',
      message: `GitHub did not acknowledge ${request.op}`,
    });
  }
  submit('acknowledged');
  const leaveBehind = 'the pull request draft state may have changed';
  let pr: ForgePrRecord;
  try {
    // GitHub acknowledges the GraphQL write before its REST read always shows it. A closed or
    // merged pull request is not lag, so it stops the wait.
    pr = await readUntil(
      async () => prRecord(request.ref.repo, await readPull(fetchImpl, token, request.ref)),
      observed => observed.state !== 'open' || observed.is_draft === draft,
      sleep
    );
  } catch (cause) {
    return unreadable(
      request,
      `${request.op} pull request could not be read back`,
      cause,
      leaveBehind
    );
  }
  return pr.state === 'open' && pr.is_draft === draft
    ? applied(request, { changed: true, pr })
    : unverified(request, `${request.op} read-back did not match`, leaveBehind, { pr });
}

/** Closes without merging: the REST update never touches the head branch. */
export async function closePullRequest(
  request: Extract<ForgeMutationRequest, { op: 'pr.close' }>,
  fetchImpl: Fetch,
  token: string,
  submit: Submit
): Promise<ForgeResponse> {
  const before = prRecord(request.ref.repo, await readPull(fetchImpl, token, request.ref));
  if (before.state === 'merged') {
    return refused(
      request,
      { kind: 'conflict', message: 'A merged pull request cannot be closed' },
      before
    );
  }
  if (before.state === 'closed') return applied(request, { changed: false, pr: before });

  const { root, path } = location(request.ref.repo);
  submit('submitted');
  await githubRequest(
    fetchImpl,
    token,
    `${root}/repos/${path}/pulls/${String(request.ref.number)}`,
    { method: 'PATCH', body: JSON.stringify({ state: 'closed' }) },
    () => {
      submit('acknowledged');
    }
  );
  const leaveBehind = 'the pull request may be closed';
  let after: Pull;
  try {
    after = await readPull(fetchImpl, token, request.ref);
  } catch (cause) {
    return unreadable(request, 'Closed pull request could not be read back', cause, leaveBehind);
  }
  // prRecord reads a merged pull request as merged, so a merge that raced the
  // close cannot pass as closed.
  const pr = prRecord(request.ref.repo, after);
  return pr.state === 'closed'
    ? applied(request, { changed: true, pr })
    : unverified(request, 'Pull request close read-back did not match', leaveBehind, { pr });
}

/**
 * The ref GitHub keeps at a pull request's head in the base repository, wherever the head
 * branch lives, a fork included.
 */
export function githubPullHeadRef(number: number): string {
  return `refs/pull/${String(number)}/head`;
}

export async function handleGithubPrHead(
  request: Extract<ForgeRequest, { op: 'pr.head' }>,
  fetchImpl: Fetch,
  token: string
): Promise<ForgeResponse> {
  const pull = await readPull(fetchImpl, token, request.ref);
  return {
    operationId: request.operationId,
    ok: true,
    result: {
      op: 'pr.head',
      value: { pr: request.ref, revision: pull.head.sha, ref: githubPullHeadRef(pull.number) },
    },
  };
}

export async function handleGithubPrView(
  request: Extract<ForgeRequest, { op: 'pr.view' }>,
  fetchImpl: Fetch,
  token: string
): Promise<ForgeResponse> {
  const view = (pull: Pull | undefined, repo: RepoRef): ForgeResponse => ({
    operationId: request.operationId,
    ok: true,
    result: {
      op: 'pr.view',
      value: pull
        ? {
            pr: prRecord(repo, pull),
            title: pull.title,
            body: pull.body ?? '',
            ...authorField(repo.host, pull.user),
            timestamps: {
              created_at: pull.created_at,
              merged_at: pull.merged_at,
              closed_at: pull.closed_at,
            },
            merge_commit: mergeCommit(pull),
          }
        : null,
    },
  });
  if (request.selector.kind === 'number') {
    return view(await readPull(fetchImpl, token, request.selector.ref), request.selector.ref.repo);
  }
  const { selector } = request;
  const { headRepo } = selector;
  let matches: readonly number[];
  if (headRepo === undefined) {
    matches = await pullsOfHeadAnywhere(fetchImpl, token, selector);
  } else {
    if (headRepo.host !== selector.repo.host) {
      return failure(request.operationId, {
        kind: 'invalid_request',
        message: 'GitHub pull request head and base repositories must use the same host',
      });
    }
    const headRepository = repositoryPath(headRepo.path);
    if (!headRepository) {
      return failure(request.operationId, {
        kind: 'invalid_request',
        message: `Invalid GitHub head repository path: ${headRepo.path}`,
      });
    }
    if (headRepo.path !== selector.repo.path) await verifyRepository(fetchImpl, token, headRepo);
    matches = await pullsOfHead(fetchImpl, token, selector, headRepository.owner);
  }
  if (selector.state !== 'any' && matches.length > 1) {
    return failure(request.operationId, {
      kind: 'conflict',
      message: 'Pull request head selector matched more than one pull request',
    });
  }
  const selected = matches.at(0);
  return view(
    selected === undefined
      ? undefined
      : await readPull(fetchImpl, token, { repo: selector.repo, number: selected }),
    selector.repo
  );
}

type HeadSelector = Extract<Extract<ForgeRequest, { op: 'pr.view' }>['selector'], { kind: 'head' }>;

/** The pull requests from `owner`'s branch, newest first when any state was asked for. */
async function pullsOfHead(
  fetchImpl: Fetch,
  token: string,
  selector: HeadSelector,
  owner: string
): Promise<number[]> {
  const { root, path } = location(selector.repo);
  // GitHub's default state is open, which is what a head selector means unless it
  // asks for any state: a branch closed long ago must not answer for the pull
  // request this head has now. For any state, GitHub lists the newest first.
  const query = `head=${encodeURIComponent(`${owner}:${selector.head}`)}${
    selector.base === undefined ? '' : `&base=${encodeURIComponent(selector.base)}`
  }${selector.state === 'any' ? '&state=all&sort=created&direction=desc&per_page=1' : ''}`;
  return z
    .array(pullSchema)
    .parse(await githubRequest(fetchImpl, token, `${root}/repos/${path}/pulls?${query}`))
    .map(pull => pull.number);
}

const headPullsSchema = z.object({
  repository: z.object({
    pullRequests: z.object({ nodes: z.array(z.object({ number: z.number().int().positive() })) }),
  }),
});

/**
 * The two newest pull requests from a branch of this name in any repository. REST filters by
 * `owner:branch` only, so it cannot find one from a fork whose owner nobody named.
 */
async function pullsOfHeadAnywhere(
  fetchImpl: Fetch,
  token: string,
  { repo, head, base, state }: HeadSelector
): Promise<number[]> {
  const { owner, repo: name } = githubRepository(repo);
  const data = headPullsSchema.parse(
    await githubGraphql(
      fetchImpl,
      token,
      repo,
      'query($owner:String!,$name:String!,$head:String!,$base:String,$states:[PullRequestState!]){repository(owner:$owner,name:$name){pullRequests(headRefName:$head,baseRefName:$base,states:$states,first:2,orderBy:{field:CREATED_AT,direction:DESC}){nodes{number}}}}',
      // JSON leaves out a filter that was not asked for, and GitHub then does not apply it.
      { owner, name, head, base, states: state === 'any' ? undefined : ['OPEN'] }
    )
  );
  return data.repository.pullRequests.nodes.map(node => node.number);
}

const commitPullsSchema = z.array(
  pullSchema.extend({ base: pullSchema.shape.base.extend({ repo: repoSchema }) })
);
const commitObjectSchema = z.object({
  repository: z.object({
    object: z.object({ __typename: z.literal('Commit'), oid: z.string() }).nullable(),
  }),
});

/**
 * GitHub's list of a commit's pull requests. For a commit on the default branch it holds only
 * the merged pull request that introduced it.
 */
export async function handleGithubPrOfCommit(
  request: Extract<ForgeRequest, { op: 'pr.of-commit' }>,
  fetchImpl: Fetch,
  token: string
): Promise<ForgeResponse> {
  const { operationId, op, repo, commit } = request;
  const answer = (
    value: Extract<Extract<ForgeResponse, { ok: true }>['result'], { op: typeof op }>['value']
  ): ForgeResponse => ({ operationId, ok: true, result: { op, value } });
  // A record names its repository as it is called now, so a moved project is told from a fork.
  const current: RepoRef = {
    host: repo.host,
    path: await currentRepositoryPath(fetchImpl, token, repo),
  };
  const { root, path } = location(current);
  let pulls: z.infer<typeof commitPullsSchema> = [];
  let rejected: GitHubError | undefined;
  try {
    pulls = await githubPages(
      fetchImpl,
      token,
      `${root}/repos/${path}/commits/${commit}/pulls`,
      page => commitPullsSchema.parse(page)
    );
  } catch (cause) {
    if (!(cause instanceof GitHubError) || cause.status !== 422) throw cause;
    rejected = cause;
  }
  // GitHub answers a commit it does not have with 422 and other refusals too, and an empty list
  // does not say that it has the commit. Only the object query proves either.
  if (pulls.length === 0) {
    const known = await commitExists(fetchImpl, token, current, commit);
    if (!known) return answer({ kind: 'unknown_commit', repo, commit });
    if (rejected) throw rejected;
  }
  return answer({
    kind: 'known',
    repo,
    commit,
    pull_requests: pulls.map(pull => {
      const base: RepoRef = { host: repo.host, path: pull.base.repo.full_name };
      return prRecord(sameRepo(base, current) ? repo : base, pull);
    }),
  });
}

async function commitExists(
  fetchImpl: Fetch,
  token: string,
  repo: RepoRef,
  commit: string
): Promise<boolean> {
  const { owner, repo: name } = githubRepository(repo);
  const { object } = commitObjectSchema.parse(
    await githubGraphql(
      fetchImpl,
      token,
      repo,
      'query($owner:String!,$name:String!,$oid:GitObjectID!){repository(owner:$owner,name:$name){object(oid:$oid){__typename oid}}}',
      { owner, name, oid: commit }
    )
  ).repository;
  if (object !== null && object.oid !== commit)
    throw new GitHubError(
      { kind: 'invalid_response', message: 'GitHub answered with another commit' },
      true
    );
  return object !== null;
}
