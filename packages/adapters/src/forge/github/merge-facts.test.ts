import { describe, expect, test } from 'bun:test';
import {
  forgeResponseSchema,
  settledChecks,
  type CommitChecksObservation,
  type ForgeRequest,
} from '@archon/forge/operations';
import { handleGithubOperation } from './operations';
import {
  cancelledBeforeItBegan,
  cancelledWithFailedJob,
  green,
  type Pushed,
  pushedBranchGitHub,
  red,
  running,
} from './pushed-branch.test-fixture';

const repo = { host: 'github.com', path: 'archon/test' };
const ref = { repo, number: 7 };
const API = 'https://api.github.com/repos/archon/test';
const GRAPHQL = 'https://api.github.com/graphql';

interface Call {
  url: string;
  query?: string;
  variables?: Record<string, unknown>;
}

/**
 * A fake GitHub answering REST by URL and GraphQL by the query it receives. An answer that is
 * a `Response` is sent as it is, so a test can answer with an error status.
 */
function fakeGitHub(answer: (call: Call) => unknown): { fetch: typeof fetch; calls: Call[] } {
  const calls: Call[] = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const body = init?.body
      ? (JSON.parse(String(init.body)) as { query: string; variables: Record<string, unknown> })
      : undefined;
    const call: Call =
      url === GRAPHQL ? { url, query: body?.query, variables: body?.variables } : { url };
    calls.push(call);
    const answered = answer(call);
    return answered instanceof Response ? answered : Response.json(answered);
  }) as typeof fetch;
  return { fetch: fetchImpl, calls };
}

async function run(request: ForgeRequest, github: { fetch: typeof fetch }) {
  return handleGithubOperation(request, { token: 'token', fetch: github.fetch });
}

const issue = (pull: boolean) => ({
  number: 7,
  repository_url: API,
  labels: [],
  html_url: `https://github.com/archon/test/${pull ? 'pull' : 'issues'}/7`,
  title: 'A title',
  body: null,
  state: 'open',
  ...(pull ? { pull_request: {} } : {}),
});
const restComment = (id: number, user: { id: number; login: string; type?: string } | null) => ({
  id,
  html_url: `https://github.com/archon/test/pull/7#issuecomment-${String(id)}`,
  issue_url: `${API}/issues/7`,
  body: `comment ${String(id)}`,
  user,
});

describe('workitem.comments', () => {
  test('reads every page and projects each author: its REST type, unknown as null, deleted as none', async () => {
    const github = fakeGitHub(({ url }) => {
      if (url === `${API}/issues/7`) return issue(true);
      if (url.endsWith('page=1'))
        return Array.from({ length: 100 }, (_, index) =>
          restComment(index + 1, { id: 42, login: 'maintainer', type: 'User' })
        );
      return [
        restComment(101, null),
        restComment(102, { id: 1, login: 'ci[bot]', type: 'Bot' }),
        restComment(103, { id: 2, login: 'acme', type: 'Organization' }),
        restComment(104, { id: 3, login: 'old' }),
        restComment(105, { id: 4, login: 'ghost', type: 'Mannequin' }),
      ];
    });
    const response = await run(
      { operationId: 'c', op: 'workitem.comments', subject: { kind: 'pr', ref } },
      github
    );
    if (!response.ok || response.result.op !== 'workitem.comments')
      throw new Error(JSON.stringify(response));
    const { workitem, comments } = response.result.value;
    expect(workitem).toMatchObject({ kind: 'pr', ref });
    expect(comments).toHaveLength(105);
    expect(comments[0]).toEqual({
      id: '1',
      author: { host: 'github.com', id: '42', login: 'maintainer', type: 'user' },
      url: 'https://github.com/archon/test/pull/7#issuecomment-1',
      body: 'comment 1',
    });
    expect(comments[100]?.author).toBeNull();
    expect(comments.slice(101).map(item => item.author?.type)).toEqual([
      'bot',
      'organization',
      null,
      null,
    ]);
    expect(forgeResponseSchema.safeParse(response).success).toBe(true);
  });

  test('refuses an issue asked for as a pull request before reading its comments', async () => {
    const github = fakeGitHub(() => issue(false));
    expect(
      await run({ operationId: 'c', op: 'workitem.comments', subject: { kind: 'pr', ref } }, github)
    ).toMatchObject({ ok: false, error: { kind: 'invalid_request' } });
    expect(github.calls.map(call => call.url)).toEqual([`${API}/issues/7`]);
  });
});

/** Answers the REST check reads with one green check run on any commit. */
function checkReads(url: string): unknown {
  if (url.includes('/check-runs'))
    return {
      check_runs: [{ id: 1, name: 'build', status: 'completed', conclusion: 'success' }],
    };
  if (url.includes('/actions/runs')) return { total_count: 0, workflow_runs: [] };
  if (url.includes('/statuses')) return [];
  throw new Error(`Unexpected URL: ${url}`);
}

describe('checks.commit', () => {
  test('reads the checks at the default branch head it resolved', async () => {
    const github = fakeGitHub(call =>
      call.url === GRAPHQL
        ? {
            data: {
              repository: { defaultBranchRef: { name: 'main', target: { oid: 'mainsha' } } },
            },
          }
        : checkReads(call.url)
    );
    const response = await run(
      { operationId: 'k', op: 'checks.commit', repo, at: { kind: 'default_branch' } },
      github
    );
    expect(response).toMatchObject({
      ok: true,
      result: {
        op: 'checks.commit',
        value: { repo, branch: 'main', revision: 'mainsha', summary: { state: 'green' } },
      },
    });
    expect(github.calls.some(call => call.url.includes('/commits/mainsha/check-runs'))).toBe(true);
  });

  test('reads a given revision without resolving a branch', async () => {
    // Only the asked commit has checks, so a read of another commit fails the test.
    const github = fakeGitHub(({ url }) => {
      if (!url.includes('/commits/abc/') && !url.includes('head_sha=abc'))
        throw new Error(`Read of another commit: ${url}`);
      return checkReads(url);
    });
    expect(
      await run(
        { operationId: 'k', op: 'checks.commit', repo, at: { kind: 'revision', revision: 'abc' } },
        github
      )
    ).toMatchObject({ ok: true, result: { value: { branch: null, revision: 'abc' } } });
    expect(github.calls.some(call => call.url === GRAPHQL)).toBe(false);
  });

  test('a given revision or the default branch carries no required set and reads no policy', async () => {
    const github = fakeGitHub(call =>
      call.url === GRAPHQL
        ? { data: { repository: { defaultBranchRef: { name: 'main', target: { oid: 'm' } } } } }
        : checkReads(call.url)
    );
    for (const at of [{ kind: 'revision', revision: 'abc' }, { kind: 'default_branch' }] as const) {
      const response = await run({ operationId: 'k', op: 'checks.commit', repo, at }, github);
      if (!response.ok) throw new Error(`Expected checks, got ${JSON.stringify(response)}`);
      expect(response.result.value).not.toHaveProperty('required');
    }
    expect(github.calls.some(call => call.url.includes('/rules/branches/'))).toBe(false);
  });

  test('a repository with no default branch is not found', async () => {
    const github = fakeGitHub(() => ({ data: { repository: { defaultBranchRef: null } } }));
    expect(
      await run(
        { operationId: 'k', op: 'checks.commit', repo, at: { kind: 'default_branch' } },
        github
      )
    ).toMatchObject({ ok: false, error: { kind: 'not_found' } });
  });
});

describe('checks.commit at a named branch', () => {
  const head = { ref: 'refs/heads/release', object: { sha: 'releasesha' } };
  const notFound = () => Response.json({ message: 'Not Found' }, { status: 404 });
  const requires = (...contexts: string[]) => [
    {
      type: 'required_status_checks',
      parameters: { required_status_checks: contexts.map(context => ({ context })) },
    },
  ];
  const checkRun = (status: string, conclusion: string | null) => ({
    id: 1,
    name: 'build',
    status,
    conclusion,
  });
  /**
   * The branch `release` at `releasesha` beside a default branch, with its check runs and
   * rulesets (no classic protection). Only a lookup of `refs/heads/release` finds it, and only
   * reads of `releasesha` have checks, so reading the wrong branch's head fails the test.
   */
  const branchGitHub = (runs: unknown[], rules: unknown, ref: unknown = head) =>
    fakeGitHub(({ url }) => {
      if (url === `${API}/git/ref/heads/release`) return ref;
      if (url.startsWith(`${API}/rules/branches/release?`)) return rules;
      if (url === `${API}/branches/release`) return {};
      if (!url.includes('/commits/releasesha/') && !url.includes('head_sha=releasesha'))
        throw new Error(`Read of another commit: ${url}`);
      if (url.includes('/check-runs')) return { check_runs: runs };
      return checkReads(url);
    });
  const read = async (github: ReturnType<typeof fakeGitHub>): Promise<CommitChecksObservation> => {
    const response = await run(
      { operationId: 'k', op: 'checks.commit', repo, at: { kind: 'branch', name: 'release' } },
      github
    );
    if (!response.ok || response.result.op !== 'checks.commit')
      throw new Error(`Expected checks, got ${JSON.stringify(response)}`);
    return response.result.value;
  };

  test('reads the checks at the head it resolved for that branch, and the set it requires', async () => {
    const github = branchGitHub([checkRun('completed', 'success')], requires('build'));
    const value = await read(github);
    expect(value).toMatchObject({
      repo,
      branch: 'release',
      revision: 'releasesha',
      required: { units: [{ unit: { name: 'build' }, state: 'green' }] },
      requiredUnknownReason: null,
      runsPending: false,
    });
    expect(settledChecks(value)).toBe('green');
    expect(github.calls.some(call => call.url.includes('/commits/releasesha/check-runs'))).toBe(
      true
    );
  });

  test.each([
    ['a red head', [checkRun('completed', 'failure')], requires('build'), 'red'],
    ['a head whose check still runs', [checkRun('in_progress', null)], requires('build'), null],
    ['a head with no checks', [], requires('build'), null],
    ['an unprotected head with no checks', [], [], null],
    [
      'an unprotected head whose checks all passed',
      [checkRun('completed', 'success')],
      [],
      'green',
    ],
    [
      'a head whose required check has not reported',
      [checkRun('completed', 'success')],
      requires('deploy'),
      null,
    ],
  ] as const)('%s settles as %p', async (_, runs, rules, settled) => {
    expect(settledChecks(await read(branchGitHub([...runs], rules)))).toBe(settled);
  });

  test('a branch whose policy cannot be read never settles', async () => {
    // A bare 403 beside a classic read that succeeded is the GitHub Free refusal, which now
    // settles as no rulesets (operations.test.ts). Any other failure leaves the set unknown.
    const value = await read(
      branchGitHub(
        [checkRun('completed', 'success')],
        Response.json({ message: 'Server Error' }, { status: 500 })
      )
    );
    expect(value.required).toBeNull();
    expect(value.requiredUnknownReason).toBeTruthy();
    expect(settledChecks(value)).toBeNull();
  });

  test('a branch the repository does not have is not found', async () => {
    expect(
      await run(
        { operationId: 'k', op: 'checks.commit', repo, at: { kind: 'branch', name: 'release' } },
        branchGitHub([], [], notFound())
      )
    ).toMatchObject({
      ok: false,
      error: { kind: 'not_found', message: expect.stringContaining('release') },
    });
  });

  test('a branch name with a slash is read as one branch', async () => {
    const github = fakeGitHub(({ url }) => {
      if (url === `${API}/git/ref/heads/release%2F1.x`)
        return { ref: 'refs/heads/release/1.x', object: { sha: 'releasesha' } };
      if (url.startsWith(`${API}/rules/branches/release%2F1.x?`)) return [];
      if (url === `${API}/branches/release%2F1.x`) return {};
      return checkReads(url);
    });
    expect(
      await run(
        {
          operationId: 'k',
          op: 'checks.commit',
          repo,
          at: { kind: 'branch', name: 'release/1.x' },
        },
        github
      )
    ).toMatchObject({
      ok: true,
      result: { value: { branch: 'release/1.x', revision: 'releasesha' } },
    });
  });

  test('a repository the token cannot read is not found, not a green read', async () => {
    const github = fakeGitHub(notFound);
    expect(
      await run(
        { operationId: 'k', op: 'checks.commit', repo, at: { kind: 'branch', name: 'release' } },
        github
      )
    ).toMatchObject({ ok: false, error: { kind: 'not_found' } });
  });
});

describe('checks.commit at a branch, since a commit', () => {
  const read = async (
    pushes: Pushed[],
    at: { sinceCommit?: string; checks?: string[] } = {},
    log?: Pushed[]
  ) => {
    const github = pushedBranchGitHub(repo.path, pushes, log);
    const response = await handleGithubOperation(
      { operationId: 'k', op: 'checks.commit', repo, at: { kind: 'branch', name: 'dev', ...at } },
      { token: 'token', fetch: github.fetch }
    );
    if (!response.ok || response.result.op !== 'checks.commit')
      throw new Error(`Expected checks, got ${JSON.stringify(response)}`);
    const value = response.result.value;
    return { value, settled: settledChecks(value), reads: github.reads };
  };
  const push = (commit: string, runs: Pushed['runs'], activity?: string): Pushed => ({
    commit,
    runs,
    activity,
  });
  // `dev` on 2026-12-29 at 12:42, when the checks on 77e5aa32 finished (#8636).
  const dev = [
    push('975f334e', running, 'push'),
    push('37a04b0b', [], 'push'),
    push('77e5aa32', green, 'push'),
    push('2b8292f0', cancelledWithFailedJob),
    push('a4128b47', cancelledWithFailedJob),
    push('e5f253ca', green),
  ];

  test('the newest commit whose checks finished answers, past a head that still runs', async () => {
    const { value, settled, reads } = await read(dev, { sinceCommit: 'a4128b47' });
    expect(value).toMatchObject({ branch: 'dev', revision: '77e5aa32', runsCancelled: false });
    expect(settled).toBe('green');
    expect(reads).toEqual(['975f334e', '37a04b0b', '77e5aa32']);
    // Without a commit to count from, only the head answers.
    expect(await read(dev)).toMatchObject({
      value: { revision: '975f334e' },
      settled: null,
      reads: ['975f334e'],
    });
  });

  test.each([
    ['cancelled', cancelledWithFailedJob],
    ['run again', running],
  ])('green before the named commit does not count, while that one is %s', async (_, runs) => {
    const { value, settled, reads } = await read(
      [push('head', running), push('a4128b47', runs), push('e5f253ca', green)],
      { sinceCommit: 'a4128b47' }
    );
    expect(value.revision).toBe('head');
    expect(settled).toBeNull();
    expect(reads).not.toContain('e5f253ca');
  });

  test('green before a named commit that no push ended at does not count', async () => {
    const pushes = [push('head', running), push('inside', running), push('older', green)];
    const { value, settled } = await read(
      pushes,
      { sinceCommit: 'inside' },
      pushes.filter(({ commit }) => commit !== 'inside')
    );
    expect(value.revision).toBe('head');
    expect(settled).toBeNull();
  });

  test.each([
    ['failed', red, 'red'],
    [
      'has one failed check while others still run',
      [{ workflow: 1, conclusion: null, checks: { lint: 'failure', test: null } }],
      null,
    ],
  ] satisfies [string, Pushed['runs'], string | null][])(
    'a head that %s answers over an older green commit',
    async (_, runs, expected) => {
      const { value, settled, reads } = await read(
        [push('head', runs), push('fixed', green), push('broken', red)],
        { sinceCommit: 'broken' }
      );
      expect(value).toMatchObject({ revision: 'head', summary: { state: 'red' } });
      expect(settled).toBe(expected as typeof settled);
      expect(reads).toEqual(['head']);
    }
  );

  test.each([
    ['whose aggregate job failed because of the cancel', cancelledWithFailedJob, []],
    ['that left no check', cancelledBeforeItBegan, ['end-to-end']],
  ])('a cancelled run %s says nothing about the branch', async (_, runs, names) => {
    const { value, settled } = await read([push('head', runs), push('older', green)]);
    expect(value).toMatchObject({ revision: 'head', runsCancelled: true });
    expect(value.units.map(({ unit }) => unit.name)).toEqual(names);
    expect(settled).toBeNull();
    // With only cancelled runs since the last green commit, that commit answers.
    const since = await read([push('head', runs), push('older', green)], { sinceCommit: 'older' });
    expect(since.value.revision).toBe('older');
    expect(since.settled).toBe('green');
  });

  test('a run that replaced a cancelled one on the same commit decides', async () => {
    const { value, settled } = await read([push('head', [...cancelledWithFailedJob, ...green])]);
    expect(value.runsCancelled).toBe(false);
    expect(settled).toBe('green');
  });

  test('named checks alone say which commit decides', async () => {
    const pushes = [
      push('head', running),
      // The named check passed beside a cancelled run.
      push('newer', cancelledBeforeItBegan),
      push('older', green),
    ];
    const revision = async (checks?: string[]) =>
      (await read(pushes, { sinceCommit: 'older', checks })).value.revision;
    expect(await revision()).toBe('older');
    expect(await revision(['end-to-end'])).toBe('newer');
    expect(await revision(['Test Suite'])).toBe('older');
    expect(await revision(['Test Suite', 'end-to-end'])).toBe('head');
  });

  test('a commit from before a force push does not answer', async () => {
    const { value, reads } = await read(
      [push('head', running), push('forced', running, 'force_push'), push('gone', green)],
      { sinceCommit: 'gone' }
    );
    expect(value.revision).toBe('head');
    expect(reads).toEqual(['head', 'forced']);
  });

  test('a push log that does not list the head yet still leads to the commits before it', async () => {
    const pushes = [push('head', running), push('fixed', green), push('broken', red)];
    const { value } = await read(pushes, { sinceCommit: 'broken' }, pushes.slice(1));
    expect(value.revision).toBe('fixed');
  });
});

describe('pr.merge-state', () => {
  // The base is not the default branch, so a comparison read from `defaultBranchRef` would show.
  const releaseBase = {
    name: 'release/x',
    target: { oid: 'releasesha' },
    compare: { behindBy: 3 },
  };
  const answer =
    (
      mergeable: string,
      mergeCommit: { oid: string } | null,
      baseRef: typeof releaseBase | null = releaseBase
    ) =>
    (call: Call): unknown =>
      call.query?.includes('baseRef')
        ? { data: { repository: { pullRequest: { baseRefName: 'release/x', baseRef } } } }
        : {
            data: {
              repository: { pullRequest: { headRefOid: 'headsha', mergeable, mergeCommit } },
            },
          };

  test.each([
    ['MERGEABLE', 'clean'],
    ['CONFLICTING', 'conflict'],
    ['UNKNOWN', 'unknown'],
  ] as const)(
    "compares the head it read with the pull request's own base: %s is %s",
    async (native, mergeable) => {
      const github = fakeGitHub(answer(native, null));
      expect(await run({ operationId: 'm', op: 'pr.merge-state', ref }, github)).toEqual({
        operationId: 'm',
        ok: true,
        result: {
          op: 'pr.merge-state',
          value: {
            ref,
            head_revision: 'headsha',
            base_branch: 'release/x',
            base_revision: 'releasesha',
            behind: 3,
            mergeable,
            merge_commit: null,
          },
        },
      });
      expect(github.calls[1]?.query).not.toContain('defaultBranchRef');
      expect(github.calls[1]?.variables).toMatchObject({ head: 'headsha', number: ref.number });
    }
  );

  test('a pull request whose base branch was deleted is not found', async () => {
    const github = fakeGitHub(answer('MERGEABLE', null, null));
    expect(await run({ operationId: 'm', op: 'pr.merge-state', ref }, github)).toMatchObject({
      ok: false,
      error: { kind: 'not_found', message: expect.stringContaining('release/x') },
    });
  });

  test('a merged pull request carries its merge commit', async () => {
    const github = fakeGitHub(answer('UNKNOWN', { oid: 'landedsha' }));
    expect(await run({ operationId: 'm', op: 'pr.merge-state', ref }, github)).toMatchObject({
      ok: true,
      result: { value: { merge_commit: 'landedsha' } },
    });
  });

  test('a GraphQL errors document is a failure, never a guessed zero', async () => {
    const github = fakeGitHub(() => ({
      errors: [{ type: 'NOT_FOUND', message: 'Could not resolve to a PullRequest' }],
    }));
    expect(await run({ operationId: 'm', op: 'pr.merge-state', ref }, github)).toMatchObject({
      ok: false,
      error: { kind: 'not_found' },
    });
  });
});
