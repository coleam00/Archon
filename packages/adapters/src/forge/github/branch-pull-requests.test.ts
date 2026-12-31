import { expect, test } from 'bun:test';
import { runForgePrOfCommitConformance } from '@archon/forge/conformance';
import { json, pull } from './lifecycle-fixture';
import { githubPluginMetadata, handleGithubOperation } from './operations';

/** The name the project was registered with; GitHub calls the repository `archon/test` now. */
const repo = { host: 'github.com', path: 'archon/old-name' };
const sha = (digit: string): string => digit.repeat(40);

/** A pull request as GitHub lists it: without `merged`, and with its base repository. */
function listed(number: number, over: Partial<ReturnType<typeof pull>> = {}, base = 'archon/test') {
  const { merged: _merged, ...row } = pull({ number, ...over });
  return { ...row, base: { ...row.base, repo: { full_name: base } } };
}
const head = (digit: string) => ({
  ref: 'elsewhere',
  sha: sha(digit),
  repo: { full_name: 'archon/test' },
});
const ended = { state: 'closed', closed_at: '2026-11-03T10:00:00Z' } as const;

const merged = listed(8, { ...ended, merged_at: ended.closed_at, head: head('8') });
const closed = listed(9, { ...ended, head: head('9') });
const open = listed(10, { head: head('a') });
const inParent = listed(3, { head: head('b') }, 'upstream/test');
const many = Array.from({ length: 101 }, (_, index) => listed(index + 1, { head: head('c') }));

/** The pull requests GitHub has under each commit; a commit not named here is unknown to it. */
const commits: Record<string, unknown[]> = {
  [sha('0')]: [],
  [sha('1')]: [merged],
  [sha('2')]: [merged, closed, open],
  [sha('3')]: [inParent],
  [sha('4')]: many,
};

function ask(commit: string, over: (url: URL) => Response | undefined = () => undefined) {
  return handleGithubOperation(
    { operationId: 'of-commit', op: 'pr.of-commit', repo, commit },
    {
      token: 'fixture',
      fetch: async (input, init) => {
        const url = new URL(String(input));
        const answer = over(url);
        if (answer) return answer;
        if (url.pathname === '/repos/archon/old-name') return json({ full_name: 'archon/test' });
        if (url.pathname === '/graphql') {
          const { oid } = (JSON.parse(String(init?.body)) as { variables: { oid: string } })
            .variables;
          const object = oid in commits ? { __typename: 'Commit', oid } : null;
          return json({ data: { repository: { object } } });
        }
        const prs =
          commits[/^\/repos\/archon\/test\/commits\/(\w+)\/pulls$/.exec(url.pathname)?.[1] ?? ''];
        if (!prs) return json({ message: 'No commit found for SHA' }, 422);
        const page = Number(url.searchParams.get('page'));
        return json(prs.slice((page - 1) * 100, page * 100));
      },
    }
  );
}

test('passes the pr.of-commit conformance kit: none, one, several, a second page and an unknown commit', async () => {
  const request = (commit: string) =>
    ({ operationId: 'of-commit', op: 'pr.of-commit', repo, commit }) as const;
  const facts = (
    row: ReturnType<typeof listed>,
    state: 'open' | 'closed' | 'merged',
    at = repo
  ) => ({
    repo: at,
    number: row.number,
    state,
    head_revision: row.head.sha,
  });
  const failures = await runForgePrOfCommitConformance(
    async operation => {
      if (operation.op !== 'pr.of-commit') throw new Error('unexpected operation');
      return ask(operation.commit);
    },
    githubPluginMetadata,
    [
      { name: 'none', request: request(sha('0')), expected: [] },
      { name: 'one', request: request(sha('1')), expected: [facts(merged, 'merged')] },
      {
        name: 'several',
        request: request(sha('2')),
        expected: [facts(merged, 'merged'), facts(closed, 'closed'), facts(open, 'open')],
      },
      {
        name: 'in the repository this one was forked from',
        request: request(sha('3')),
        expected: [facts(inParent, 'open', { host: 'github.com', path: 'upstream/test' })],
      },
      {
        name: 'more than a page',
        request: request(sha('4')),
        expected: many.map(row => facts(row, 'open')),
      },
      { name: 'unknown', request: request(sha('f')), expected: 'unknown_commit' },
    ]
  );
  expect(failures).toEqual([]);
});

test('an empty list for a commit GitHub does not have is an unknown commit', async () => {
  const answer = await ask(sha('f'), url =>
    url.pathname.endsWith('/pulls') ? json([]) : undefined
  );
  expect(answer).toMatchObject({ ok: true, result: { value: { kind: 'unknown_commit' } } });
});

test('a list GitHub refuses or cuts short is a failure, never a shorter answer', async () => {
  const secondPage = await ask(sha('4'), url =>
    url.searchParams.get('page') === '2' ? json({ message: 'server error' }, 500) : undefined
  );
  expect(secondPage).toMatchObject({ ok: false, error: { kind: 'unavailable' } });
  // GitHub has the commit, so its 422 is some other refusal.
  const refused = await ask(sha('0'), url =>
    url.pathname.endsWith('/pulls') ? json({ message: 'refused' }, 422) : undefined
  );
  expect(refused).toMatchObject({ ok: false, error: { status: 422 } });
});

test('a head in any repository finds a pull request from a fork, and refuses to choose between two open ones', async () => {
  const variables: Record<string, unknown>[] = [];
  const view = (numbers: number[], state?: 'any') =>
    handleGithubOperation(
      {
        operationId: 'any-repo',
        op: 'pr.view',
        selector: { kind: 'head', repo, head: 'feature', ...(state ? { state } : {}) },
      },
      {
        token: 'fixture',
        fetch: async (input, init) => {
          const url = String(input);
          if (url.endsWith('/graphql')) {
            variables.push(
              (JSON.parse(String(init?.body)) as { variables: object }).variables as never
            );
            const nodes = numbers.map(number => ({ number }));
            return json({ data: { repository: { pullRequests: { nodes } } } });
          }
          const number = Number(url.split('/').at(-1));
          const fork = { ref: 'feature', sha: sha('d'), repo: { full_name: 'someone/test' } };
          return json(pull({ number, head: fork }));
        },
      }
    );
  expect(await view([12])).toMatchObject({
    ok: true,
    result: { value: { pr: { repo, number: 12, head_repo: { path: 'someone/test' } } } },
  });
  expect(await view([])).toMatchObject({ ok: true, result: { value: null } });
  expect(await view([13, 12])).toMatchObject({ ok: false, error: { kind: 'conflict' } });
  // For any state the newest answers, and no state filter is sent.
  expect(await view([13, 12], 'any')).toMatchObject({ result: { value: { pr: { number: 13 } } } });
  const asked = { owner: 'archon', name: 'old-name', head: 'feature' };
  expect(variables[0]).toEqual({ ...asked, states: ['OPEN'] });
  expect(variables.at(-1)).toEqual(asked);
});
