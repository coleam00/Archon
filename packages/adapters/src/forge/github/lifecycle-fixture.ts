import type { ForgeRequest, ForgeResponse } from '@archon/forge/operations';
import { handleGithubOperation } from './operations';
import { expect } from 'bun:test';
const repo = { host: 'github.com', path: 'archon/test' };
const ROOT = 'https://api.github.com/repos/archon/test';

export function json(value: unknown, status = 200, headers?: Record<string, string>): Response {
  return Response.json(value, { status, headers });
}

interface PullState {
  number: number;
  node_id: string;
  html_url: string;
  title: string;
  body: string | null;
  state: 'open' | 'closed';
  draft: boolean;
  merged?: boolean;
  merge_commit_sha?: string | null;
  created_at: string;
  merged_at: string | null;
  closed_at: string | null;
  user?: { id: number; login: string } | null;
  head: { ref: string; sha: string; repo: { full_name: string } | null };
  base: { ref: string; sha: string; repo: { full_name: string } };
}

export function pull(overrides: Partial<PullState> = {}): PullState {
  return {
    number: 7,
    node_id: 'PR_node',
    html_url: 'https://github.com/archon/test/pull/7',
    title: 'A title',
    body: 'A body',
    state: 'open',
    draft: true,
    created_at: '2026-11-01T09:00:00Z',
    merged_at: null,
    closed_at: null,
    head: { ref: 'feature', sha: 'headsha', repo: { full_name: 'archon/test' } },
    base: { ref: 'dev', sha: 'basesha', repo: { full_name: 'archon/test' } },
    ...overrides,
  };
}

/**
 * A GitHub that applies writes to one pull request and one comment list, so a
 * read-back sees what a write did — or, with `lose`, does not.
 */
export function fakeGitHub(
  options: {
    pull?: PullState;
    comments?: { id: number; body: string }[];
    lose?: boolean;
    /** How many pull reads after an acknowledged draft change still show the old draft state. */
    staleReads?: number;
    /** How the pull request stores a body it is sent; verbatim when absent. */
    store?: (body: string) => string;
    status?: (url: string, method: string) => number | undefined;
    network?: (url: string, method: string) => boolean;
  } = {}
) {
  const state = options.pull ?? pull();
  const comments = options.comments ?? [];
  const calls: { url: string; method: string }[] = [];
  let nextId = 900;
  // The draft state a lagging read has not shown yet, applied once the stale reads are spent.
  let pendingDraft: { draft: boolean; staleReads: number } | undefined;
  const readPull = () => {
    if (pendingDraft && pendingDraft.staleReads-- <= 0) {
      state.draft = pendingDraft.draft;
      pendingDraft = undefined;
    }
    return json(state);
  };
  const changeDraft = (init?: RequestInit) => {
    const payload = JSON.parse(String(init?.body)) as {
      query: string;
      variables: { id: string };
    };
    expect(payload.variables.id).toBe(state.node_id);
    const mutation = payload.query.includes('convertPullRequestToDraft')
      ? 'convertPullRequestToDraft'
      : 'markPullRequestReadyForReview';
    if (!options.lose)
      pendingDraft = {
        draft: mutation === 'convertPullRequestToDraft',
        staleReads: options.staleReads ?? 0,
      };
    return json({ data: { [mutation]: { pullRequest: { id: state.node_id } } } });
  };
  const commentById = (url: string, method: string, init?: RequestInit) => {
    const id = Number(url.split('/issues/comments/')[1]);
    if (method === 'PATCH' && !options.lose) {
      const existing = comments.find(row => row.id === id);
      if (existing) existing.body = JSON.parse(String(init?.body)).body as string;
    }
    const row = comments.find(entry => entry.id === id);
    return row === undefined
      ? json({ message: 'gone' }, 404)
      : json({
          id: row.id,
          body: row.body,
          html_url: `https://github.com/archon/test/pull/7#c${String(row.id)}`,
          issue_url: `${ROOT}/issues/7`,
        });
  };
  const commentList = (url: string, method: string, init?: RequestInit) => {
    if (method === 'POST') {
      const id = nextId++;
      const body = JSON.parse(String(init?.body)).body as string;
      if (!options.lose) comments.push({ id, body });
      return json({
        id,
        body,
        html_url: `https://github.com/archon/test/pull/7#c${String(id)}`,
        issue_url: `${ROOT}/issues/7`,
      });
    }
    const page = Number(new URL(url).searchParams.get('page') ?? '1');
    return json(
      page === 1
        ? comments.map(row => ({
            id: row.id,
            body: row.body,
            html_url: `https://github.com/archon/test/pull/7#c${String(row.id)}`,
            issue_url: `${ROOT}/issues/7`,
          }))
        : []
    );
  };
  const createPull = (init?: RequestInit) => {
    const payload = JSON.parse(String(init?.body)) as Record<string, unknown>;
    if (!options.lose) {
      state.title = payload.title as string;
      state.body = payload.body as string;
      state.draft = payload.draft as boolean;
    }
    return json(state);
  };
  // The REST update carries a new title, a new body or both, or a new state.
  const updatePull = (init?: RequestInit) => {
    const update = JSON.parse(String(init?.body)) as Partial<PullState>;
    if (update.body != null && options.store) update.body = options.store(update.body);
    if (!options.lose) Object.assign(state, update);
    return json(state);
  };
  const fetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = String(input);
    const method = init?.method ?? 'GET';
    calls.push({ url, method });
    if (options.network?.(url, method)) throw new TypeError('network down');
    const status = options.status?.(url, method);
    if (status !== undefined) return json({ message: 'refused' }, status);
    if (url.includes('/graphql')) {
      return changeDraft(init);
    }
    if (url.endsWith('/repos/archon/test')) return json({ full_name: 'archon/test' });
    if (url.includes('/issues/comments/')) {
      return commentById(url, method, init);
    }
    if (url.includes('/issues/7/comments')) {
      return commentList(url, method, init);
    }
    if (url.includes('/issues/7')) {
      return json({
        number: 7,
        repository_url: ROOT,
        labels: [],
        html_url: 'https://github.com/archon/test/issues/7',
        title: 'Issue title',
        body: 'Issue body',
        state: 'open',
      });
    }
    if (url.includes('/pulls?')) return json([state]);
    if (url.includes('/pulls/7')) return method === 'PATCH' ? updatePull(init) : readPull();
    if (url.endsWith('/pulls') && method === 'POST') {
      return createPull(init);
    }
    throw new Error(`Unexpected ${method} ${url}`);
  };
  return { fetch, state, comments, calls };
}

/** When the merge fixture's pull request reads back as merged. */
export const MERGED_AT = '2026-11-20T09:30:00Z';

export function mergeGitHub(
  options: {
    stale?: boolean;
    status?: number;
    /** Headers on the `status` answer to the merge, such as a rate limit's. */
    headers?: Record<string, string>;
    lost?: boolean;
    commitMismatch?: boolean;
    supplementalMissing?: boolean;
    mergedFalse?: boolean;
    readFailed?: boolean;
    /** What the first pull reads after the merge show instead of it, one entry per read. */
    readBacks?: Partial<PullState>[];
    /** Merged before the request, by hand. */
    alreadyMerged?: boolean;
    /** The forge reports no merge time for the merged pull request. */
    noMergeTime?: boolean;
  } = {}
) {
  let wrote = options.alreadyMerged ?? false;
  const readBacks = [...(options.readBacks ?? [])];
  const mergedAt = options.noMergeTime ? null : MERGED_AT;
  const writes: unknown[] = [];
  const mergePull = (init: RequestInit) => {
    writes.push(JSON.parse(String(init.body)));
    if (options.lost) throw new Error('token must never escape');
    if (options.status) return json({}, options.status, options.headers);
    wrote = true;
    return json({ merged: !options.mergedFalse, sha: 'landed' });
  };
  const fetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = String(input);
    if (init?.method === 'PUT') {
      return mergePull(init);
    }
    if (url.includes('/git/commits/')) {
      if (options.supplementalMissing) return json({}, 403);
      return json({
        sha: options.commitMismatch ? 'wrong' : 'landed',
        tree: { sha: 'landed-tree' },
        parents: [{ sha: 'base' }, { sha: 'headsha' }],
      });
    }
    if (wrote && options.readFailed) return json({}, 500);
    return json({
      ...pull({
        draft: false,
        merged: wrote,
        state: wrote ? 'closed' : 'open',
        merged_at: wrote ? mergedAt : null,
        closed_at: wrote ? MERGED_AT : null,
      }),
      head: {
        ref: 'feature',
        sha: options.stale ? 'other' : 'headsha',
        repo: { full_name: repo.path },
      },
      merge_commit_sha: wrote ? 'landed' : null,
      ...(wrote ? readBacks.shift() : undefined),
    });
  };
  return { fetch, writes };
}

export function rerunGitHub(
  options: {
    prHead?: string;
    check?: Record<string, unknown>;
    run?: Record<string, unknown>;
    oldAttempt?: boolean;
    /** How many reads after the rerun still show the old attempt before the new one appears. */
    staleReads?: number;
    failureGroup?: string;
    failureStatus?: number;
    readFailed?: boolean;
  } = {}
) {
  const posted: string[] = [];
  let staleReads = options.staleReads ?? 0;
  const postRerun = (runId: string) => {
    posted.push(runId);
    if (options.failureGroup === runId) {
      if (options.failureStatus) return json({}, options.failureStatus);
      throw new Error('network dropped');
    }
    return new Response(null, { status: 201 });
  };
  const fetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = new URL(String(input));
    if (url.pathname.endsWith('/pulls/7'))
      return json({ head: { sha: options.prHead ?? 'headsha' } });
    const segments = url.pathname.split('/');
    const id = segments[segments.length - 1];
    if (url.pathname.includes('/check-runs/'))
      return json({
        id: Number(id),
        name: 'same-name',
        head_sha: 'headsha',
        status: 'completed',
        conclusion: 'cancelled',
        app: { slug: 'github-actions' },
        check_suite: { id: Number(id) === 3 ? 200 : 100 },
        ...options.check,
      });
    const runId = init?.method === 'POST' ? segments[segments.length - 2] : id;
    if (init?.method === 'POST') {
      return postRerun(runId);
    }
    if (posted.includes(runId) && options.readFailed) return json({}, 500);
    return json({
      id: Number(runId),
      head_sha: 'headsha',
      check_suite_id: Number(runId),
      run_attempt: posted.includes(runId) && !options.oldAttempt && staleReads-- <= 0 ? 2 : 1,
      status: 'completed',
      conclusion: 'failure',
      ...options.run,
    });
  };
  return { fetch, posted };
}

export async function run(
  request: ForgeRequest,
  github: ReturnType<typeof fakeGitHub>
): Promise<ForgeResponse> {
  return handleGithubOperation(request, {
    token: 'token',
    fetch: github.fetch,
    // Read-backs that wait for GitHub to catch up must not wait in real time.
    sleep: async () => undefined,
  });
}
