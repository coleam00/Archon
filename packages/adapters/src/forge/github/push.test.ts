/**
 * `pr.push` against one local server that answers GitHub's REST reads from the same bare
 * repositories it serves over `git http-backend`.
 */
import { afterAll, beforeAll, beforeEach, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { answerGitHttp, basicLogin, loginRequired } from '@archon/git/test-utils';
import { removeTempTree } from '@archon/paths/test-utils';
import { json, pull } from './lifecycle-fixture';
import { handleGithubOperation } from './operations';

const TOKEN = 'synthetic-push-token';
const PROJECT = 'acme/app';
const FORK = 'contributor/app';
const savedUrl = process.env.GITHUB_URL;
let root: string;
let checkout: string;
/** The head the contributor left, a commit on top of it, and one beside it. */
let theirs: string;
let ours: string;
let beside: string;
let server: ReturnType<typeof Bun.serve>;

/** What GitHub says about the one pull request; each test changes what it is about. */
const initial = { headRepo: PROJECT, edits: false, owner: 'User' };
let github = { ...initial };
/** The head branch, new for each test. */
let branch = '';
let tests = 0;
/** Called for every request; a promise it returns is the answer, so one that never ends stalls. */
let intercept: (path: string) => Promise<Response> | undefined = () => undefined;
let receivePacks = 0;

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: 'pipe' }).trim();
}
function commit(message: string): string {
  const author = [
    '-c',
    'user.name=t',
    '-c',
    'user.email=t@example.test',
    '-c',
    'commit.gpgSign=false',
  ];
  git(checkout, ...author, 'commit', '--quiet', '--allow-empty', '-m', message);
  return git(checkout, 'rev-parse', 'HEAD');
}
const served = (repo: string): string => join(root, 'served', `${repo}.git`);
/** The commit `name` is at, or an empty string when the branch does not exist. */
function branchAt(repo: string, name = branch): string {
  return git(served(repo), 'for-each-ref', '--format=%(objectname)', `refs/heads/${name}`);
}

function rest(path: string): Response {
  if (path === `/repos/${PROJECT}/pulls/7`) {
    const at = branchAt(github.headRepo);
    const head = {
      ref: branch,
      sha: at || theirs,
      repo: { full_name: github.headRepo, owner: { type: github.owner } },
    };
    return json({
      ...pull({ head, base: { ref: 'main', sha: theirs, repo: { full_name: PROJECT } } }),
      // GitHub closes a pull request whose head branch is deleted.
      state: at ? 'open' : 'closed',
      closed_at: at ? null : '2026-11-03T10:00:00Z',
      maintainer_can_modify: github.edits,
    });
  }
  const [, repo, name] = /^\/repos\/([^/]+\/[^/]+)(?:\/git\/ref\/heads\/(.+))?$/.exec(path) ?? [];
  if (!repo) return json({}, 404);
  if (name) {
    const sha = branchAt(repo, name);
    return sha ? json({ object: { sha } }) : json({}, 404);
  }
  return json({ html_url: 'https://github.com/a/b', permissions: { push: repo === PROJECT } });
}

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), 'archon-pr-push-'));
  checkout = join(root, 'checkout');
  git(root, 'init', '--quiet', '--initial-branch=main', checkout);
  commit('base');
  beside = commit('beside');
  git(checkout, 'reset', '--quiet', '--hard', 'HEAD~1');
  theirs = commit('theirs');
  for (const repo of [PROJECT, FORK]) {
    git(root, 'clone', '--quiet', '--bare', checkout, served(repo));
    git(served(repo), 'fetch', '--quiet', checkout, beside);
    await mkdir(join(served(repo), 'hooks'), { recursive: true });
    await writeFile(
      join(served(repo), 'hooks', 'pre-receive'),
      '#!/bin/sh\nif grep -q protected; then exit 1; fi\n',
      { mode: 0o755 }
    );
  }
  ours = commit('ours');
  server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch: async request => {
      const { pathname } = new URL(request.url);
      if (request.method === 'POST' && pathname.endsWith('/git-receive-pack')) receivePacks++;
      const intercepted = intercept(pathname);
      if (intercepted) return await intercepted;
      if (pathname === '/api/graphql')
        return json({ data: { repository: { viewerPermission: 'READ' } } });
      if (pathname.startsWith('/api/v3/')) return rest(pathname.slice('/api/v3'.length));
      const { user, password } = basicLogin(request);
      return user && password === TOKEN
        ? await answerGitHttp(request, { projectRoot: join(root, 'served'), home: root, user })
        : loginRequired();
    },
  });
  process.env.GITHUB_URL = `http://127.0.0.1:${String(server.port)}`;
});
afterAll(async () => {
  if (savedUrl === undefined) delete process.env.GITHUB_URL;
  else process.env.GITHUB_URL = savedUrl;
  await server.stop(true);
  await removeTempTree(root);
});
beforeEach(() => {
  github = { ...initial };
  branch = `feat/change-${String(++tests)}`;
  intercept = () => undefined;
  receivePacks = 0;
});

/** Leaves the contributor's branch at `at`, as the pull request's head. */
function contribute(headRepo = PROJECT, at = theirs): void {
  github.headRepo = headRepo;
  git(served(headRepo), 'update-ref', `refs/heads/${branch}`, at);
}
const push = (pushDeadline?: AbortSignal): ReturnType<typeof handleGithubOperation> =>
  handleGithubOperation(
    {
      operationId: 'push',
      op: 'pr.push',
      ref: { repo: { host: `127.0.0.1:${String(server.port)}`, path: PROJECT }, number: 7 },
      checkout,
      commit: ours,
      expectedHead: theirs,
    },
    { token: TOKEN, sleep: async () => undefined, ...(pushDeadline ? { pushDeadline } : {}) }
  );

test.each([
  ["the project's repository", PROJECT, false],
  ['a fork that allows maintainer edits', FORK, true],
] as const)('a commit lands on %s, and a repeat changes nothing', async (_, repo, edits) => {
  contribute(repo);
  github.edits = edits;
  for (const changed of [true, false])
    expect(await push()).toMatchObject({
      ok: true,
      result: { value: { outcome: 'applied', changed, pr: { head_revision: ours } } },
    });
  expect(branchAt(repo)).toBe(ours);
  expect(receivePacks).toBe(1);
});

test.each([
  ['maintainer_edits_disabled', (): void => contribute(FORK)],
  [
    'organization_fork',
    (): void => {
      contribute(FORK);
      github.owner = 'Organization';
    },
  ],
  ['head_moved', (): void => contribute(PROJECT, beside)],
  ['head_branch_deleted', (): void => undefined],
] as const)('%s is its own reason, and nothing is pushed', async (kind, arrange) => {
  arrange();
  const before = branchAt(github.headRepo);
  expect(await push()).toMatchObject({
    ok: false,
    error: { kind },
    mutation: { outcome: 'refused' },
  });
  expect(branchAt(github.headRepo)).toBe(before);
  expect(receivePacks).toBe(0);
});

test('a head that moves while the push runs is told from any other rejection', async () => {
  contribute();
  intercept = path => {
    if (path.endsWith('/info/refs'))
      git(served(PROJECT), 'update-ref', `refs/heads/${branch}`, beside);
    return undefined;
  };
  expect(await push()).toMatchObject({
    error: { kind: 'head_moved' },
    mutation: { outcome: 'refused' },
  });
  expect(branchAt(PROJECT)).toBe(beside);

  branch = 'protected';
  intercept = () => undefined;
  contribute();
  expect(await push()).toMatchObject({
    error: { kind: 'conflict' },
    mutation: { outcome: 'refused' },
  });
  expect(branchAt(PROJECT)).toBe(theirs);
});

test.each([
  ['a read', '/pulls/7', 'refused', 0],
  ['the sign-in', '/info/refs', 'refused', 0],
  ['the push itself', '/git-receive-pack', 'outcome_unknown', 1],
] as const)('a forge that stalls on %s ends at the deadline', async (_, at, outcome, sent) => {
  contribute();
  const deadline = new AbortController();
  intercept = path => {
    if (!path.endsWith(at)) return undefined;
    deadline.abort();
    return new Promise(() => undefined);
  };
  expect(await push(deadline.signal)).toMatchObject({
    ok: false,
    error: { kind: 'timeout' },
    mutation: { outcome },
  });
  expect(receivePacks).toBe(sent);
});
