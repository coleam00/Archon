import { describe, expect, spyOn, test } from 'bun:test';
import { resolve } from 'node:path';
import { discoverPlugins } from '@archon/forge/discovery';
import { checkForgeAccess, dispatchForge, FORGE_PLUGIN_TIMEOUT_MS } from '@archon/forge/dispatch';
import type { ForgeRequest } from '@archon/forge/operations';
import { githubPluginMetadata, handleGithubOperation } from './operations';
import { cancelledWithFailedJob, pushedBranchGitHub } from './pushed-branch.test-fixture';
import { readRequiredContexts } from './required-checks';
import { rateLimitRetryAt, type Fetch } from '@archon/core/github-auth/github-client';
import { pull } from './lifecycle-fixture';

const invalidRemotePaths = [
  'team',
  'team/repo/extra',
  'team/.git',
  'team/%2E%2E',
  'team/../owner/repo.git',
  'team/%2E%2E/owner/repo.git',
  'team/..git',
  'team/...git',
  'team/%2E.git',
  'team/%2E%2E.git',
  'team\\../owner/repo.git',
  'team/..\\owner/repo.git',
];

// An HTTP(S) URL reads a backslash, raw or percent-encoded, as a path separator.
const invalidHttpRemotePaths = [
  'team\\extra/repo.git',
  'team/repo%5Cextra.git',
  'team%5cextra/repo.git',
  '\\team/repo.git',
  '/\\team/repo.git',
  '//\\\\team/extra/repo.git',
];

const checksRequest = {
  operationId: 'operation-1',
  op: 'checks.state',
  ref: { repo: { host: 'github.com', path: 'archon/test' }, number: 42 },
} satisfies ForgeRequest;

function json(value: unknown, status = 200): Response {
  return Response.json(value, { status });
}

const failingFetch = async (): Promise<never> => {
  throw new Error('Resolution must not fetch');
};

describe('GitHub outbound producer', () => {
  test('publishes bounded metadata without naming the child credential', () => {
    expect(githubPluginMetadata).toEqual({
      protocol: 1,
      name: 'github',
      version: '1',
      forge: 'github',
      hosts: ['github.com'],
      remoteAliases: { 'ssh.github.com': 'github.com', 'ssh.github.com:443': 'github.com' },
      capabilities: [
        'resolve',
        'resolve:subject',
        'checks.state',
        'checks.commit',
        'checks.commit:since',
        'checks.logs',
        'workitem.view',
        'workitem.comments',
        'workitem.create',
        'workitem.labels.set',
        'workitem.label.add',
        'workitem.label.remove',
        'workitem.assignee.add',
        'workitem.assignee.remove',
        'workitem.comment.upsert',
        'workitem.close',
        'workitem.edit-body',
        'workitem.list',
        'workitem.label.added',
        'workitem.opened',
        'workitem.search',
        'repo.labels.list',
        'repo.label.ensure',
        'pr.view',
        'pr.view:any-state',
        'pr.view:any-head-repo',
        'pr.of-commit',
        'pr.create',
        'pr.edit',
        'pr.ready',
        'pr.draft',
        'pr.close',
        'pr.push',
        'comment.upsert',
        'pr.merge',
        'checks.rerun',
        'pr.reviews',
        'pr.threads',
        'pr.merge-state',
        'pr.head',
        'pr.files',
        'repo.file',
        'pr.thread.reply',
        'pr.thread.resolve',
        'pr.review.submit',
        'attachment.put',
        'actor.self',
        'repo.overview',
        'repo.identity',
      ],
      display: { name: 'GitHub', icon: expect.stringMatching(/^[A-Za-z0-9+/]+=*$/) },
      mutationConditions: { 'pr.merge': ['head'] },
      token_env: ['GH_TOKEN', 'GITHUB_TOKEN'],
      remedies: {
        no_credential: expect.stringContaining('archon auth github'),
      },
    });
  });

  test.each([
    [
      'HTTP URL',
      'http://GHES.example.test:8080/Archon/Repo.git',
      'ghes.example.test:8080',
      'Archon/Repo',
    ],
    ...[
      ['http', '80'],
      ['https', '443'],
    ].map(([protocol, port]) => [
      `${protocol} port ${port}`,
      `${protocol}://GHES.example.test:${port}/Archon/Repo.git`,
      `ghes.example.test:${port}`,
      'Archon/Repo',
    ]),
    ['https URL', 'https://github.com/Archon/Repo.git', 'github.com', 'Archon/Repo'],
    ['GHES hostname', 'https://constructor/Archon/Repo.git', 'constructor', 'Archon/Repo'],
    ...[
      'git@ssh.github.com:Archon/Repo.git',
      'git@SSH.GitHub.COM:Archon/Repo.git',
      'ssh://git@ssh.github.com:443/Archon/Repo.git',
      'ssh://git@SSH.GitHub.COM:443/Archon/Repo.git',
      'ssh://git@ssh.github.com/Archon/Repo.git',
    ].map(remote => ['alternate SSH host', remote, 'github.com', 'Archon/Repo']),
    ...['22', '8443'].map(port => [
      'alternate SSH nondefault port',
      `ssh://git@ssh.github.com:${port}/Archon/Repo.git`,
      `ssh.github.com:${port}`,
      'Archon/Repo',
    ]),
    [
      'SSH URL',
      'ssh://git@github.example.test/Archon/Repo.git',
      'github.example.test',
      'Archon/Repo',
    ],
    // URL parsing strips tab, newline and carriage return from every scheme.
    ...[
      ['http', 'te\tam/repo.git'],
      ['https', 'team/re\npo.git'],
      ['ssh', 'te\ram/repo.git'],
    ].map(([protocol, path]) => [
      `${protocol} normalized path ${JSON.stringify(path)}`,
      `${protocol}://ghes.example.test:8080/${path}`,
      'ghes.example.test:8080',
      'team/repo',
    ]),
    [
      'SSH backslash owner',
      'ssh://ghes.example.test:8080/team\\extra/repo.git',
      'ghes.example.test:8080',
      'team\\extra/repo',
    ],
    [
      'SSH backslash repository',
      'ssh://ghes.example.test:8080/team/repo\\extra.git',
      'ghes.example.test:8080',
      'team/repo\\extra',
    ],
    ['SCP-like SSH', 'git@github.com:Archon/Repo.git', 'github.com', 'Archon/Repo'],
    ['SCP-like IPv6', 'git@[::1]:Archon/Repo.git', '[::1]', 'Archon/Repo'],
    ...['git+ssh', 'ssh+git'].map(scheme => [
      `${scheme} URL`,
      `${scheme}://git@github.com/Archon/Repo.git`,
      'github.com',
      'Archon/Repo',
    ]),
  ])('resolves an explicit %s remote', async (_label, remote, host, path) => {
    const response = await handleGithubOperation(
      { operationId: 'resolve-1', op: 'resolve', remote },
      {
        token: undefined,
        fetch: async () => {
          throw new Error('Resolution must not fetch');
        },
      }
    );
    expect(response).toMatchObject({
      ok: true,
      result: { op: 'resolve', value: { kind: 'resolved', repo: { host, path } } },
    });
  });

  test('resolved SSH aliases use canonical GitHub API origins', async () => {
    const previous = process.env.GITHUB_URL;
    process.env.GITHUB_URL = 'https://ssh.github.com';
    try {
      const resolved = await handleGithubOperation(
        {
          operationId: 'alias',
          op: 'resolve',
          remote: 'ssh://git@ssh.github.com:443/owner/repo.git',
        },
        { token: undefined, fetch: failingFetch }
      );
      if (
        !resolved.ok ||
        resolved.result.op !== 'resolve' ||
        resolved.result.value.kind !== 'resolved'
      ) {
        throw new Error('Expected a resolved repository');
      }
      const urls: string[] = [];
      const read = await handleGithubOperation(
        { operationId: 'labels', op: 'repo.labels.list', repo: resolved.result.value.repo },
        {
          token: 'canonical-secret',
          fetch: async url => {
            urls.push(String(url));
            return json([]);
          },
        }
      );
      expect(read).toMatchObject({
        ok: true,
        result: {
          op: 'repo.labels.list',
          value: { repo: { host: 'github.com', path: 'owner/repo' } },
        },
      });
      expect(urls).toEqual(['https://api.github.com/repos/owner/repo/labels?per_page=100&page=1']);
    } finally {
      if (previous === undefined) delete process.env.GITHUB_URL;
      else process.env.GITHUB_URL = previous;
    }
  });

  test('an exact-claim reference still uses the canonical GitHub API origin', async () => {
    const previous = process.env.GITHUB_URL;
    process.env.GITHUB_URL = 'https://ssh.github.com';
    try {
      const urls: string[] = [];
      const read = await handleGithubOperation(
        {
          operationId: 'labels-exact',
          op: 'repo.labels.list',
          repo: { host: 'github.com', path: 'owner/repo', claimHost: 'ssh.github.com:443' },
        },
        {
          token: 'exact-secret',
          fetch: async url => {
            urls.push(String(url));
            return json([]);
          },
        }
      );
      expect(read).toMatchObject({
        ok: true,
        result: {
          op: 'repo.labels.list',
          value: { repo: { host: 'github.com', path: 'owner/repo' } },
        },
      });
      expect(urls).toEqual(['https://api.github.com/repos/owner/repo/labels?per_page=100&page=1']);
    } finally {
      if (previous === undefined) delete process.env.GITHUB_URL;
      else process.env.GITHUB_URL = previous;
    }
  });

  test.each([
    ['a pull request', 'https://github.com/Archon/Repo/pull/42', { kind: 'pr', number: 42 }],
    ['an issue', 'https://github.com/Archon/Repo/issues/7', { kind: 'issue', number: 7 }],
    [
      'a link to one comment',
      'https://github.com/Archon/Repo/pull/42#issuecomment-9',
      { kind: 'pr', number: 42 },
    ],
  ])('resolves the web URL of %s to its repository and number', async (_label, remote, subject) => {
    const response = await handleGithubOperation(
      { operationId: 'resolve-web', op: 'resolve', remote, web: true },
      { token: undefined, fetch: failingFetch }
    );
    expect(response).toMatchObject({
      ok: true,
      result: {
        op: 'resolve',
        value: { kind: 'resolved', repo: { host: 'github.com', path: 'Archon/Repo' }, subject },
      },
    });
  });

  test.each([
    'https://github.com/Archon/Repo',
    'https://github.com/Archon/Repo/pull/0',
    'https://github.com/Archon/Repo/tree/main',
    'git@github.com:Archon/Repo.git',
  ])('answers none for %s, which names no issue or pull request', async remote => {
    const response = await handleGithubOperation(
      { operationId: 'resolve-web', op: 'resolve', remote, web: true },
      { token: undefined, fetch: failingFetch }
    );
    expect(response).toMatchObject({ ok: true, result: { value: { kind: 'none' } } });
  });

  test.each([
    'https://secret@github.com/a/b.git',
    'http://secret@ghes.example.test:8080/a/b.git',
    'http://:secret@ghes.example.test:8080/a/b.git',
    'http://user:secret@ghes.example.test:8080/a/b.git',
    'http://ghes.example.test:8080/a/b.git?query=1',
    'http://ghes.example.test:8080/a/b.git#fragment',
    'ssh://ghes.example.test:8080/a/b.git?',
    'ssh://ghes.example.test:8080/a/b.git#',
    'git+ssh://git:secret@github.com/a/b.git',
    'git+ssh://git@github.com/a/b.git?query=1',
    'git+ssh://git@github.com/a/b.git#fragment',
  ])('rejects credentials, queries and fragments: %s', async remote => {
    expect(
      await handleGithubOperation(
        { operationId: 'resolve-invalid', op: 'resolve', remote },
        { token: undefined }
      )
    ).toMatchObject({ ok: false, error: { kind: 'invalid_request' } });
  });

  test.each([
    '/workspace/local-repository',
    ...['http', 'https', 'ssh'].flatMap(protocol =>
      invalidRemotePaths.map(path => `${protocol}://ghes.example.test:8080/${path}`)
    ),
    ...invalidHttpRemotePaths.map(path => `https://ghes.example.test:8080/${path}`),
    'http://ghes.example.test:8080\\team/repo.git',
    'https://ghes.example.test:8080\\team/extra/repo.git',
    'git@ghes.example.test:team/..git',
    'git@ghes.example.test:team/...git',
  ])('treats invalid repository paths as none: %s', async remote => {
    expect(
      await handleGithubOperation(
        { operationId: 'resolve-invalid', op: 'resolve', remote },
        { token: undefined }
      )
    ).toEqual({
      operationId: 'resolve-invalid',
      ok: true,
      result: { op: 'resolve', value: { kind: 'none', forge: 'none' } },
    });
  });

  test('reads the qualified PR head and preserves check identities and latest statuses', async () => {
    const urls: string[] = [];
    const fetch = async (input: string | URL | Request) => {
      const url = String(input);
      urls.push(url);
      if (url.endsWith('/pulls/42'))
        return json({ head: { sha: 'exact-head-revision' }, base: { ref: 'main' } });
      if (url.endsWith('/branches/main')) return json({});
      if (url.includes('/rules/branches/')) return json([]);
      if (url.includes('/actions/runs')) return json({ total_count: 0, workflow_runs: [] });
      if (url.includes('/check-runs')) {
        return json({
          check_runs: [
            { id: 10, name: 'build', status: 'completed', conclusion: 'success' },
            { id: 11, name: 'build', status: 'completed', conclusion: 'failure' },
            { id: 12, name: 'deploy', status: 'completed', conclusion: 'action_required' },
            { id: 13, name: 'future', status: 'mysterious', conclusion: 'new_result' },
          ],
        });
      }
      if (url.includes('/statuses')) {
        return json([
          { id: 22, context: 'security', state: 'success' },
          { id: 21, context: 'SECURITY', state: 'failure' },
          { id: 23, context: 'external-ci', state: 'pending' },
        ]);
      }
      throw new Error(`Unexpected URL: ${url}`);
    };

    const response = await handleGithubOperation(checksRequest, { token: 'token', fetch });
    expect(response).toMatchObject({
      ok: true,
      result: {
        op: 'checks.state',
        value: {
          ref: checksRequest.ref,
          revision: 'exact-head-revision',
          // The base requires nothing: a known empty set, not an unknown one.
          required: { units: [], summary: { state: 'none' } },
          summary: {
            state: 'red',
            counts: { total: 6, green: 2, red: 1, pending: 1, gated: 1, unknown: 1 },
          },
        },
      },
    });
    if (!response.ok || response.result.op !== 'checks.state') throw new Error('expected checks');
    expect(
      response.result.value.units.map(unit => [unit.unit.kind, unit.unit.id, unit.unit.name])
    ).toEqual([
      ['check', '10', 'build'],
      ['check', '11', 'build'],
      ['check', '12', 'deploy'],
      ['check', '13', 'future'],
      ['commit_status', '22', 'security'],
      ['commit_status', '23', 'external-ci'],
    ]);
    expect(urls).toContain(
      'https://api.github.com/repos/archon/test/commits/exact-head-revision/check-runs?filter=latest&per_page=100&page=1'
    );
  });

  test('paginates statuses and uses the enterprise API root from the qualified host', async () => {
    const seen: string[] = [];
    const firstPage = Array.from({ length: 100 }, (_, index) => ({
      id: index,
      context: `context-${String(index)}`,
      state: 'success',
    }));
    const fetch = async (input: string | URL | Request) => {
      const url = String(input);
      seen.push(url);
      if (url.endsWith('/pulls/7')) return json({ head: { sha: 'abc123' }, base: { ref: 'main' } });
      if (url.endsWith('/branches/main')) return json({});
      if (url.includes('/rules/branches/')) return json([]);
      if (url.includes('/actions/runs')) return json({ total_count: 0, workflow_runs: [] });
      if (url.includes('/check-runs')) return json({ check_runs: [] });
      if (url.endsWith('page=1')) return json(firstPage);
      if (url.endsWith('page=2')) return json([{ id: 101, context: 'last', state: 'success' }]);
      throw new Error(`Unexpected URL: ${url}`);
    };
    const response = await handleGithubOperation(
      {
        operationId: 'enterprise',
        op: 'checks.state',
        ref: { repo: { host: 'github.example.test', path: 'owner/repo' }, number: 7 },
      },
      { token: 'token', fetch }
    );
    expect(response).toMatchObject({
      ok: true,
      result: { value: { summary: { counts: { total: 101 } } } },
    });
    expect(seen.every(url => url.startsWith('https://github.example.test/api/v3/'))).toBe(true);
    expect(seen.some(url => url.includes('/statuses?per_page=100&page=2'))).toBe(true);
  });

  test('keeps missing credentials and API failures structured', async () => {
    expect(await handleGithubOperation(checksRequest, { token: undefined })).toMatchObject({
      ok: false,
      error: { kind: 'no_credential' },
    });
    expect(
      await handleGithubOperation(checksRequest, {
        token: 'token',
        fetch: async () => json({ message: 'gone' }, 404),
      })
    ).toMatchObject({ ok: false, error: { kind: 'not_found', status: 404 } });
  });
});

describe('GitHub executable protocol', () => {
  const executable = resolve(import.meta.dir, 'plugin.ts');

  async function run(args: string[], stdin = '', token?: string) {
    const child = Bun.spawn([process.execPath, executable, ...args], {
      stdin: 'pipe',
      stdout: 'pipe',
      stderr: 'pipe',
      env: token === undefined ? {} : { ARCHON_FORGE_TOKEN: token },
    });
    child.stdin.write(stdin);
    child.stdin.end();
    const [exitCode, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    return { exitCode, stdout, stderr };
  }

  test('prints metadata through the actual executable', async () => {
    const result = await run(['metadata']);
    expect(result).toEqual({
      exitCode: 0,
      stdout: `${JSON.stringify(githubPluginMetadata)}\n`,
      stderr: '',
    });
  });

  test('returns a structured exit-one error for malformed input', async () => {
    const result = await run(['op', 'checks.state'], '{');
    expect(result.exitCode).toBe(1);
    expect(JSON.parse(result.stdout)).toEqual({
      operationId: 'invalid',
      ok: false,
      error: { kind: 'invalid_request', message: 'stdin must contain one UTF-8 JSON request' },
    });
    expect(result.stderr).toBe('');
  });

  test('runs resolve through the actual executable without ambient authentication', async () => {
    const request = {
      operationId: 'resolve-exec',
      op: 'resolve',
      remote: 'git@github.com:owner/repo.git',
    };
    const result = await run(['op', 'resolve'], JSON.stringify(request));
    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({
      operationId: 'resolve-exec',
      ok: true,
      result: { op: 'resolve', value: { repo: { host: 'github.com', path: 'owner/repo' } } },
    });
  });
});

test('passes the public read conformance kit for an external-status-only repository', async () => {
  const { runForgeReadConformance } = await import('@archon/forge/conformance');
  const ref = { repo: { host: 'github.com', path: 'owner/repo' }, number: 1 };
  const failures = await runForgeReadConformance(
    request =>
      handleGithubOperation(request, {
        token: 'fixture',
        fetch: async input => {
          const url = String(input);
          if (url.includes('/pulls/'))
            return json({ head: { sha: 'fixture-revision' }, base: { ref: 'main' } });
          if (url.endsWith('/branches/main')) return json({});
          if (url.includes('/rules/branches/')) return json([]);
          if (url.includes('/actions/runs')) return json({ total_count: 0, workflow_runs: [] });
          if (url.includes('/check-runs')) return json({ check_runs: [] });
          return json([{ id: 55, context: 'external/status', state: 'success' }]);
        },
      }),
    [
      {
        name: 'external CI',
        request: { operationId: 'conformance', op: 'checks.state', ref },
        expected: {
          revision: 'fixture-revision',
          state: 'green',
          units: [{ kind: 'commit_status', id: '55' }],
        },
      },
    ]
  );
  expect(failures).toEqual([]);
});

test('passes the public read conformance kit for the head of an unprotected branch', async () => {
  const { runForgeReadConformance } = await import('@archon/forge/conformance');
  const repo = { host: 'github.com', path: 'owner/repo' };
  const failures = await runForgeReadConformance(
    request =>
      handleGithubOperation(request, {
        token: 'fixture',
        fetch: async input => {
          const url = String(input);
          // The default branch `main` has another head, so reading it instead of `release` fails.
          if (url.endsWith('/graphql'))
            return json({
              data: {
                repository: { defaultBranchRef: { name: 'main', target: { oid: 'main-head' } } },
              },
            });
          if (url.endsWith('/git/ref/heads/release'))
            return json({ ref: 'refs/heads/release', object: { sha: 'release-head' } });
          if (url.endsWith('/branches/release')) return json({});
          if (url.includes('/rules/branches/')) return json([]);
          if (!url.includes('release-head')) return json({ message: 'Not Found' }, 404);
          if (url.includes('/actions/runs')) return json({ total_count: 0, workflow_runs: [] });
          if (url.includes('/check-runs')) return json({ check_runs: [] });
          return json([{ id: 55, context: 'external/status', state: 'success' }]);
        },
      }),
    [
      {
        name: 'release head',
        request: {
          operationId: 'conformance',
          op: 'checks.commit',
          repo,
          at: { kind: 'branch', name: 'release' },
        },
        expected: {
          revision: 'release-head',
          state: 'green',
          units: [{ kind: 'commit_status', id: '55' }],
          settled: 'green',
        },
      },
    ]
  );
  expect(failures).toEqual([]);
});

test('a branch head counts only the checks pushes to it ran; the same commit read as a revision counts all', async () => {
  const { runForgeReadConformance } = await import('@archon/forge/conformance');
  const repo = { host: 'github.com', path: 'owner/repo' };
  const headSha = 'dev-head';
  const run = (
    id: number,
    suite: number,
    workflow: number,
    [event, branch]: [string, string],
    conclusion: string | null
  ) => ({
    id,
    head_sha: headSha,
    check_suite_id: suite,
    workflow_id: workflow,
    event,
    head_branch: branch,
    run_attempt: 1,
    status: conclusion === null ? 'in_progress' : 'completed',
    conclusion,
  });
  const check = (
    id: number,
    suite: number,
    name: string,
    status: string,
    conclusion: string | null
  ) => ({
    id,
    name,
    head_sha: headSha,
    app: { slug: 'github-actions' },
    check_suite: { id: suite },
    status,
    conclusion,
  });
  const invoke = (request: ForgeRequest) =>
    handleGithubOperation(request, {
      token: 'fixture',
      fetch: async input => {
        const url = String(input);
        if (url.endsWith('/git/ref/heads/dev'))
          return json({ ref: 'refs/heads/dev', object: { sha: headSha } });
        if (url.endsWith('/branches/dev')) return json({});
        if (url.includes('/rules/branches/')) return json([]);
        // The push to dev passed. A hand dispatch of the same workflow failed on the same
        // commit, a scheduled run of another workflow is still running there, and a push to
        // `release`, cut at the same commit, failed newest of all.
        if (url.includes('/actions/runs'))
          return json({
            total_count: 4,
            workflow_runs: [
              run(100, 10, 7, ['push', 'dev'], 'success'),
              run(200, 20, 7, ['workflow_dispatch', 'dev'], 'failure'),
              run(300, 30, 9, ['schedule', 'dev'], null),
              run(400, 40, 7, ['push', 'release'], 'failure'),
            ],
          });
        if (url.includes('/check-runs'))
          return json({
            check_runs: [
              check(1, 10, 'test', 'completed', 'success'),
              check(2, 20, 'test', 'completed', 'failure'),
              check(3, 30, 'nightly', 'in_progress', null),
              check(4, 40, 'test', 'completed', 'failure'),
            ],
          });
        return json([]);
      },
    });
  const failures = await runForgeReadConformance(invoke, [
    {
      name: 'dev head with a dispatched, a scheduled and another branch push run',
      request: {
        operationId: 'conformance',
        op: 'checks.commit',
        repo,
        at: { kind: 'branch', name: 'dev' },
      },
      expected: {
        revision: headSha,
        state: 'green',
        units: [{ kind: 'check', id: '1', rerun: { id: '100', attempt: 1 } }],
        settled: 'green',
      },
    },
    {
      name: 'the same commit as a revision',
      request: {
        operationId: 'conformance',
        op: 'checks.commit',
        repo,
        at: { kind: 'revision', revision: headSha },
      },
      expected: {
        revision: headSha,
        state: 'red',
        units: [
          { kind: 'check', id: '3' },
          { kind: 'check', id: '4' },
        ],
      },
    },
  ]);
  expect(failures).toEqual([]);
});

test('passes the read conformance kit for a branch head whose run was cancelled', async () => {
  const { runForgeReadConformance } = await import('@archon/forge/conformance');
  const repo = { host: 'github.com', path: 'owner/repo' };
  const github = pushedBranchGitHub(repo.path, [
    { commit: 'dev-head', runs: cancelledWithFailedJob },
  ]);
  const failures = await runForgeReadConformance(
    request => handleGithubOperation(request, { token: 'fixture', fetch: github.fetch }),
    [
      {
        name: 'dev head with a cancelled run',
        request: {
          operationId: 'conformance',
          op: 'checks.commit',
          repo,
          at: { kind: 'branch', name: 'dev' },
        },
        expected: { revision: 'dev-head', state: 'none', units: [], settled: null },
      },
    ]
  );
  expect(failures).toEqual([]);
});

test('passes the pr.head conformance kit for a same-repository and a fork pull request', async () => {
  const { runForgePrHeadConformance } = await import('@archon/forge/conformance');
  const repo = { host: 'github.com', path: 'archon/test' };
  const fork = pull({
    number: 8,
    head: { ref: 'main', sha: 'f'.repeat(40), repo: { full_name: 'contributor/test' } },
  });
  const failures = await runForgePrHeadConformance(
    request =>
      handleGithubOperation(request, {
        token: 'fixture',
        fetch: async input => {
          const url = String(input);
          if (url.endsWith('/repos/archon/test/pulls/7'))
            return json(pull({ head: { ref: 'feature', sha: 'a'.repeat(40), repo: null } }));
          if (url.endsWith('/repos/archon/test/pulls/8')) return json(fork);
          return json({ message: 'Not Found' }, 404);
        },
      }),
    githubPluginMetadata,
    [
      {
        name: 'same repository',
        request: { operationId: 'head-7', op: 'pr.head', ref: { repo, number: 7 } },
        expected: { revision: 'a'.repeat(40), ref: 'refs/pull/7/head' },
      },
      {
        name: 'fork',
        request: { operationId: 'head-8', op: 'pr.head', ref: { repo, number: 8 } },
        expected: { revision: 'f'.repeat(40), ref: 'refs/pull/8/head' },
      },
    ]
  );
  expect(failures).toEqual([]);
  const missing = await handleGithubOperation(
    { operationId: 'head-9', op: 'pr.head', ref: { repo, number: 9 } },
    { token: 'fixture', fetch: async () => json({ message: 'Not Found' }, 404) }
  );
  expect(missing).toMatchObject({ ok: false, error: { kind: 'not_found' } });
});

test.each([
  ['action_required', 'head', true, true],
  ['action_required', 'old-head', false, false],
  [null, 'head', false, true],
  [null, 'old-head', false, false],
  ['success', 'head', false, false],
] as const)(
  'approval and unfinished-run evidence come from workflow runs at the current head: %s %s',
  async (conclusion, head, approvalPending, runsPending) => {
    const response = await handleGithubOperation(checksRequest, {
      token: 'token',
      fetch: async input => {
        const url = String(input);
        if (url.includes('/pulls/')) return json({ head: { sha: 'head' }, base: { ref: 'main' } });
        if (url.endsWith('/branches/main')) return json({});
        if (url.includes('/rules/branches/')) return json([]);
        if (url.includes('/actions/runs'))
          return json({
            total_count: 1,
            workflow_runs: [
              {
                id: 100,
                head_sha: head,
                check_suite_id: 10,
                workflow_id: 1,
                event: 'push',
                head_branch: 'main',
                run_attempt: 1,
                status: conclusion === null ? 'waiting' : 'completed',
                conclusion,
              },
            ],
          });
        if (url.includes('/check-runs')) return json({ check_runs: [] });
        return json([]);
      },
    });
    expect(response).toMatchObject({
      ok: true,
      result: { value: { approvalPending, runsPending, units: [], summary: { state: 'none' } } },
    });
  }
);

describe('checks a pull request’s base requires', () => {
  const policy = (rules: unknown, branch: unknown) => async (input: string | URL | Request) => {
    const url = String(input);
    if (url.includes('/pulls/')) return json({ head: { sha: 'head' }, base: { ref: 'release/1' } });
    if (url.includes('/rules/branches/release%2F1'))
      return rules instanceof Response ? rules : json(rules);
    if (url.endsWith('/branches/release%2F1'))
      return branch instanceof Response ? branch : json(branch);
    if (url.includes('/actions/runs')) return json({ total_count: 0, workflow_runs: [] });
    if (url.includes('/check-runs'))
      return json({
        check_runs: [{ id: 7, name: 'build', status: 'completed', conclusion: 'success' }],
      });
    if (url.includes('/statuses')) return json([{ id: 9, context: 'Lint', state: 'success' }]);
    throw new Error(`Unexpected URL: ${url}`);
  };

  test('rulesets and classic protection are merged; a context not reported is expected', async () => {
    const response = await handleGithubOperation(checksRequest, {
      token: 'token',
      fetch: policy(
        [
          { type: 'deletion' },
          {
            type: 'required_status_checks',
            parameters: { required_status_checks: [{ context: 'build' }, { context: 'deploy' }] },
          },
        ],
        {
          protection: {
            required_status_checks: {
              enforcement_level: 'non_admins',
              contexts: ['lint'],
              // Only in the classic `checks` array: required, and not reported yet.
              checks: [{ context: 'build' }, { context: 'e2e' }],
            },
          },
        }
      ),
    });
    if (!response.ok || response.result.op !== 'checks.state') throw new Error('expected checks');
    const { required } = response.result.value;
    // A check run by exact name, a commit status by case-folded context, and one missing.
    expect(required?.units.map(unit => [unit.unit.kind, unit.unit.name, unit.nativeState])).toEqual(
      [
        ['check', 'build', 'completed'],
        ['check', 'deploy', 'expected'],
        ['commit_status', 'Lint', 'success'],
        ['check', 'e2e', 'expected'],
      ]
    );
    expect(required?.summary.counts.pending).toBe(2);
  });

  test('reads the checks at a given commit, with the base the pull request names', async () => {
    const urls: string[] = [];
    const read = policy([], {});
    const response = await handleGithubOperation(
      { ...checksRequest, revision: 'pinned' },
      {
        token: 'token',
        fetch: async input => {
          urls.push(String(input));
          return read(input);
        },
      }
    );
    if (!response.ok || response.result.op !== 'checks.state') throw new Error('expected checks');
    expect(response.result.value.revision).toBe('pinned');
    expect(urls.some(url => url.includes('/commits/pinned/check-runs'))).toBe(true);
    expect(urls.some(url => url.includes('/commits/head/'))).toBe(false);
  });

  test('a run that completes between the reads cannot leave its last job out of a finished read', async () => {
    // GitHub's state moves on while the observation reads: the Actions run completes, and
    // its last job, which failed, registers, as the Actions answer arrives. A check read made
    // before that answer, in either order, sees only the earlier green job; one made after
    // it sees the failure too.
    let actionsAnswered = false;
    const response = await handleGithubOperation(checksRequest, {
      token: 'token',
      fetch: async input => {
        const url = String(input);
        if (url.includes('/pulls/')) return json({ head: { sha: 'head' }, base: { ref: 'main' } });
        if (url.endsWith('/branches/main')) return json({});
        if (url.includes('/rules/branches/')) return json([]);
        if (url.includes('/actions/runs')) {
          // Every request already started gets to GitHub before this answer comes back.
          await new Promise(resolve => setTimeout(resolve, 0));
          actionsAnswered = true;
          const run = {
            id: 1,
            head_sha: 'head',
            check_suite_id: 10,
            workflow_id: 1,
            event: 'push',
            head_branch: 'main',
            run_attempt: 1,
          };
          return json({
            total_count: 1,
            workflow_runs: [{ ...run, status: 'completed', conclusion: 'failure' }],
          });
        }
        if (url.includes('/check-runs')) {
          const lint = { id: 7, name: 'lint', status: 'completed', conclusion: 'success' };
          const e2e = { id: 8, name: 'e2e', status: 'completed', conclusion: 'failure' };
          return json({ check_runs: actionsAnswered ? [lint, e2e] : [lint] });
        }
        return json([]);
      },
    });
    if (!response.ok || response.result.op !== 'checks.state') throw new Error('expected checks');
    expect(response.result.value.runsPending).toBe(false);
    expect(response.result.value.summary.state).toBe('red');
  });

  test('classic protection that is off requires nothing', async () => {
    const response = await handleGithubOperation(checksRequest, {
      token: 'token',
      fetch: policy([], {
        protection: { required_status_checks: { enforcement_level: 'off', contexts: ['deploy'] } },
      }),
    });
    if (!response.ok || response.result.op !== 'checks.state') throw new Error('expected checks');
    expect(response.result.value.required?.units).toEqual([]);
  });

  const UPGRADE_MESSAGE =
    'Upgrade to GitHub Pro or make this repository public to enable this feature.';
  const refused = (message: string, headers?: Record<string, string>) =>
    Response.json({ message }, { status: 403, headers });

  type RefusedRulesOptions = {
    branch?: unknown;
    calls?: string[];
  };

  /** A rulesets read GitHub refuses, beside the classic branch read `options.branch` answers. */
  const refusedRulesPolicy =
    (rules: Response, options: RefusedRulesOptions = {}) =>
    async (input: string | URL | Request) => {
      const url = String(input);
      const answer = (value: Response | unknown) =>
        value instanceof Response ? value : json(value);
      if (url.includes('/pulls/'))
        return json({ head: { sha: 'head' }, base: { ref: 'release/1' } });
      if (url.includes('/rules/branches/release%2F1')) {
        options.calls?.push('rules');
        return rules;
      }
      if (url.endsWith('/branches/release%2F1')) {
        options.calls?.push('branch');
        return answer(options.branch ?? {});
      }
      if (url.includes('/actions/runs')) return json({ total_count: 0, workflow_runs: [] });
      if (url.includes('/check-runs'))
        return json({
          check_runs: [{ id: 7, name: 'build', status: 'completed', conclusion: 'success' }],
        });
      if (url.includes('/statuses')) return json([{ id: 9, context: 'Lint', state: 'success' }]);
      throw new Error(`Unexpected URL: ${url}`);
    };

  // `rules/branches` is a read-level endpoint: a token that can read the repository gets 200 on
  // a Pro or Team repository, and only a private repository on GitHub Free answers 403 for lack
  // of the feature. A token with no access answers 404, and a rate limit is not that 403.
  test('a rulesets 403 with no rate-limit headers counts as no rulesets when the classic read succeeds', async () => {
    const calls: string[] = [];
    const response = await handleGithubOperation(checksRequest, {
      token: 'token',
      fetch: refusedRulesPolicy(refused('the response message is not read'), {
        branch: {
          protection: {
            required_status_checks: {
              enforcement_level: 'non_admins',
              contexts: ['lint', 'e2e'],
            },
          },
        },
        calls,
      }),
    });
    if (!response.ok || response.result.op !== 'checks.state') throw new Error('expected checks');
    expect(response.result.value.requiredUnknownReason).toBeNull();
    expect(
      response.result.value.required?.units.map(unit => [
        unit.unit.kind,
        unit.unit.name,
        unit.nativeState,
      ])
    ).toEqual([
      ['commit_status', 'Lint', 'success'],
      ['check', 'e2e', 'expected'],
    ]);
    // The rule reads the two policy endpoints and nothing else: no repository read, no `/user`.
    expect([...calls].sort()).toEqual(['branch', 'rules']);
  });

  test('a rulesets 403 with no classic checks has a known empty required set', async () => {
    const response = await handleGithubOperation(checksRequest, {
      token: 'token',
      fetch: refusedRulesPolicy(refused(UPGRADE_MESSAGE)),
    });
    if (!response.ok || response.result.op !== 'checks.state') throw new Error('expected checks');
    expect(response.result.value.requiredUnknownReason).toBeNull();
    expect(response.result.value.required).toEqual({
      units: [],
      summary: {
        state: 'none',
        counts: { total: 0, green: 0, red: 0, pending: 0, gated: 0, unknown: 0 },
      },
    });
  });

  test.each([
    ['exhausted quota', { 'x-ratelimit-remaining': '0' }],
    ['retry-after', { 'retry-after': '60' }],
  ] as [string, Record<string, string>][])(
    'a rate-limited rulesets 403 (%s) stays unknown',
    async (_name, headers) => {
      const calls: string[] = [];
      const response = await handleGithubOperation(checksRequest, {
        token: 'token',
        fetch: refusedRulesPolicy(refused(UPGRADE_MESSAGE, headers), { calls }),
      });
      if (!response.ok || response.result.op !== 'checks.state') throw new Error('expected checks');
      expect(response.result.value.required).toBeNull();
      expect(response.result.value.requiredUnknownReason).toContain('HTTP 403');
      expect([...calls].sort()).toEqual(['branch', 'rules']);
    }
  );

  // The classic read of the same observation is what proves the token can read the repository,
  // so a rulesets 403 beside a failed classic read proves nothing.
  test('a rulesets 403 whose classic branch read failed stays unknown', async () => {
    const response = await handleGithubOperation(checksRequest, {
      token: 'token',
      fetch: refusedRulesPolicy(refused(UPGRADE_MESSAGE), {
        branch: json({ message: 'refused' }, 403),
      }),
    });
    if (!response.ok || response.result.op !== 'checks.state') throw new Error('expected checks');
    expect(response.result.value.required).toBeNull();
    expect(response.result.value.requiredUnknownReason).toContain('HTTP 403');
  });

  // A bare 403 is the GitHub Free limitation above, not an unknown set, when the classic read
  // of the same observation succeeds.
  test.each([429, 503])(
    'a rules read that fails (%p) keeps the check facts and leaves the required set unknown',
    async status => {
      const response = await handleGithubOperation(checksRequest, {
        token: 'token',
        fetch: policy(json({ message: 'refused' }, status), {}),
      });
      if (!response.ok || response.result.op !== 'checks.state') throw new Error('expected checks');
      // Nothing can settle on an unknown set; every other reader keeps its check facts.
      expect(response.result.value.required).toBeNull();
      expect(response.result.value.summary.counts.total).toBe(2);
    }
  );

  test.each([403, 503])(
    'a classic protection read that fails (%p) leaves the required set unknown, even beside readable rulesets',
    async status => {
      const response = await handleGithubOperation(checksRequest, {
        token: 'token',
        fetch: policy(
          [
            {
              type: 'required_status_checks',
              parameters: { required_status_checks: [{ context: 'build' }] },
            },
          ],
          json({ message: 'refused' }, status)
        ),
      });
      if (!response.ok || response.result.op !== 'checks.state') throw new Error('expected checks');
      // Classic protection may require checks the rulesets do not; unread, the set is unknown.
      expect(response.result.value.required).toBeNull();
      // The operator can tell this from a wait that is merely pending.
      expect(response.result.value.requiredUnknownReason).toContain(`HTTP ${String(status)}`);
      expect(response.result.value.summary.counts.total).toBe(2);
    }
  );

  /** A request that never answers and, like fetch, rejects once its signal aborts. */
  const untilCancelled = (init?: RequestInit) =>
    new Promise<Response>((_, reject) =>
      init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true })
    );

  test('a policy read that stalls is cut off as unknown inside the plugin deadline, keeping the check facts', async () => {
    const deadlines: number[] = [];
    const timeout = AbortSignal.timeout.bind(AbortSignal);
    // The shipped deadline is asked for, then answered at once so the test does not wait it out.
    const shortened = spyOn(AbortSignal, 'timeout').mockImplementation(ms => {
      deadlines.push(ms);
      return timeout(1);
    });
    const answered = policy([], {});
    try {
      const response = await handleGithubOperation(checksRequest, {
        token: 'token',
        fetch: async (input, init) => {
          const url = String(input);
          if (!url.includes('/branches/')) return answered(input);
          // A forge that never answers the policy reads: like fetch, it only rejects once
          // cancelled, so the operation returns only if the deadline aborts both reads.
          return untilCancelled(init);
        },
      });
      if (!response.ok || response.result.op !== 'checks.state') throw new Error('expected checks');
      expect(response.result.value.required).toBeNull();
      expect(response.result.value.requiredUnknownReason).toBeString();
      // Every caller keeps the checks themselves; only settlement reads `required`.
      expect(
        response.result.value.units.map(unit => [unit.unit.kind, unit.unit.name, unit.state])
      ).toEqual([
        ['check', 'build', 'green'],
        ['commit_status', 'Lint', 'green'],
      ]);
    } finally {
      shortened.mockRestore();
    }
    expect(deadlines).toHaveLength(1);
    expect(deadlines[0]).toBeLessThan(FORGE_PLUGIN_TIMEOUT_MS);
  });

  test('a failing policy read aborts its sibling instead of waiting out the timeout', async () => {
    const signals: (AbortSignal | null | undefined)[] = [];
    // The rulesets read never answers; the classic protection read is refused at once.
    const fetchImpl: Fetch = async (input, init) => {
      signals.push(init?.signal);
      return String(input).includes('/rules/branches/')
        ? untilCancelled(init)
        : json({ message: 'refused' }, 403);
    };
    const started = Date.now();
    const read = await readRequiredContexts(
      fetchImpl,
      'token',
      { host: 'github.com', path: 'archon/test' },
      'main',
      30_000
    );
    expect(read.contexts).toBeNull();
    expect(read.reason).toContain('HTTP 403');
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(signals.every(signal => signal?.aborted)).toBe(true);
  });
});

test('a requested check run is pending, not unknown', async () => {
  const response = await handleGithubOperation(checksRequest, {
    token: 'token',
    fetch: async input => {
      const url = String(input);
      if (url.includes('/pulls/')) return json({ head: { sha: 'head' }, base: { ref: 'main' } });
      if (url.endsWith('/branches/main')) return json({});
      if (url.includes('/rules/branches/')) return json([]);
      if (url.includes('/actions/runs')) return json({ total_count: 0, workflow_runs: [] });
      if (url.includes('/check-runs'))
        return json({
          check_runs: [{ id: 7, name: 'build', status: 'requested', conclusion: null }],
        });
      return json([]);
    },
  });
  expect(response).toMatchObject({
    ok: true,
    result: { value: { units: [{ state: 'pending', phase: 'pending' }] } },
  });
});

test('failed or truncated Actions enumeration cannot certify absence of approval', async () => {
  for (const reply of [json({}, 403), json({ total_count: 1001, workflow_runs: [] })]) {
    const response = await handleGithubOperation(checksRequest, {
      token: 'token',
      fetch: async input => {
        const url = String(input);
        if (url.includes('/pulls/')) return json({ head: { sha: 'head' }, base: { ref: 'main' } });
        if (url.endsWith('/branches/main')) return json({});
        if (url.includes('/rules/branches/')) return json([]);
        if (url.includes('/actions/runs')) return reply;
        if (url.includes('/check-runs')) return json({ check_runs: [] });
        return json([]);
      },
    });
    expect(response.ok).toBe(false);
  }
});

test('check suites resolve opaque rerun groups, preserving distinct same-name check units', async () => {
  const response = await handleGithubOperation(checksRequest, {
    token: 'token',
    fetch: async input => {
      const url = String(input);
      if (url.includes('/pulls/')) return json({ head: { sha: 'head' }, base: { ref: 'main' } });
      if (url.endsWith('/branches/main')) return json({});
      if (url.includes('/rules/branches/')) return json([]);
      if (url.includes('/actions/runs'))
        return json({
          total_count: 1,
          workflow_runs: [
            {
              id: 900,
              head_sha: 'head',
              check_suite_id: 10,
              workflow_id: 1,
              event: 'push',
              head_branch: 'main',
              run_attempt: 3,
              status: 'completed',
              conclusion: 'failure',
            },
          ],
        });
      if (url.includes('/check-runs'))
        return json({
          check_runs: [1, 2].map(id => ({
            id,
            name: 'same',
            head_sha: 'head',
            app: { slug: 'github-actions' },
            check_suite: { id: 10 },
            status: 'completed',
            conclusion: 'failure',
          })),
        });
      return json([{ id: 3, context: 'external', state: 'failure' }]);
    },
  });
  if (!response.ok || response.result.op !== 'checks.state') throw new Error('expected checks');
  expect(response.result.value.units.map(unit => [unit.unit.id, unit.rerun])).toEqual([
    ['1', { id: '900', attempt: 3 }],
    ['2', { id: '900', attempt: 3 }],
    ['3', null],
  ]);
});

describe('a check is its newest run across suites of one workflow', () => {
  type Run = { id: number; suite: number; name: string; conclusion: string; slug?: string };
  async function unitsFor(
    runs: Run[],
    workflows: { id: number; suite: number; workflow: number }[]
  ) {
    const response = await handleGithubOperation(checksRequest, {
      token: 'token',
      fetch: async input => {
        const url = String(input);
        if (url.includes('/pulls/')) return json({ head: { sha: 'head' }, base: { ref: 'main' } });
        if (url.endsWith('/branches/main')) return json({});
        if (url.includes('/rules/branches/')) return json([]);
        if (url.includes('/actions/runs'))
          return json({
            total_count: workflows.length,
            workflow_runs: workflows.map(run => ({
              id: run.id,
              head_sha: 'head',
              check_suite_id: run.suite,
              workflow_id: run.workflow,
              event: 'push',
              head_branch: 'main',
              run_attempt: 1,
              status: 'completed',
              conclusion: 'success',
            })),
          });
        if (url.includes('/check-runs'))
          return json({
            check_runs: runs.map(run => ({
              id: run.id,
              name: run.name,
              head_sha: 'head',
              app: { slug: run.slug ?? 'github-actions' },
              check_suite: { id: run.suite },
              status: 'completed',
              conclusion: run.conclusion,
            })),
          });
        return json([]);
      },
    });
    if (!response.ok || response.result.op !== 'checks.state') throw new Error('expected checks');
    return response.result.value;
  }

  test('a cancelled older run is superseded by a green newer run', async () => {
    const value = await unitsFor(
      [
        { id: 1, suite: 10, name: 'test', conclusion: 'cancelled' },
        { id: 2, suite: 10, name: 'static', conclusion: 'cancelled' },
        { id: 3, suite: 20, name: 'test', conclusion: 'success' },
        { id: 4, suite: 20, name: 'static', conclusion: 'success' },
      ],
      [
        { id: 100, suite: 10, workflow: 7 },
        { id: 200, suite: 20, workflow: 7 },
      ]
    );
    expect(value.summary.state).toBe('green');
    expect(value.units.map(unit => [unit.unit.id, unit.rerun])).toEqual([
      ['3', { id: '200', attempt: 1 }],
      ['4', { id: '200', attempt: 1 }],
    ]);
  });

  test('a failed newer run stays red after an older run passed', async () => {
    const value = await unitsFor(
      [
        { id: 1, suite: 10, name: 'test', conclusion: 'success' },
        { id: 3, suite: 20, name: 'test', conclusion: 'failure' },
      ],
      [
        { id: 100, suite: 10, workflow: 7 },
        { id: 200, suite: 20, workflow: 7 },
      ]
    );
    expect(value.summary.state).toBe('red');
    expect(value.units.map(unit => [unit.unit.id, unit.rerun])).toEqual([
      ['3', { id: '200', attempt: 1 }],
    ]);
  });

  test('a failed check present only in the older suite keeps the commit red', async () => {
    const value = await unitsFor(
      [
        { id: 1, suite: 10, name: 'deploy', conclusion: 'failure' },
        { id: 2, suite: 10, name: 'test', conclusion: 'cancelled' },
        { id: 3, suite: 20, name: 'test', conclusion: 'success' },
      ],
      [
        { id: 100, suite: 10, workflow: 7 },
        { id: 200, suite: 20, workflow: 7 },
      ]
    );
    expect(value.summary.state).toBe('red');
    expect(value.units.map(unit => [unit.unit.id, unit.rerun])).toEqual([
      ['1', { id: '100', attempt: 1 }],
      ['3', { id: '200', attempt: 1 }],
    ]);
  });

  test('a rerun in the older suite is the newest run of its check', async () => {
    const value = await unitsFor(
      [
        { id: 5, suite: 10, name: 'test', conclusion: 'success' },
        { id: 3, suite: 20, name: 'test', conclusion: 'failure' },
      ],
      [
        { id: 100, suite: 10, workflow: 7 },
        { id: 200, suite: 20, workflow: 7 },
      ]
    );
    expect(value.units.map(unit => unit.unit.id)).toEqual(['5']);
  });

  test('same-name checks of different workflows, apps or unknown workflows each count', async () => {
    const value = await unitsFor(
      [
        { id: 1, suite: 10, name: 'test', conclusion: 'failure' },
        { id: 2, suite: 20, name: 'test', conclusion: 'success' },
        { id: 3, suite: 30, name: 'test', conclusion: 'failure' },
        { id: 4, suite: 40, name: 'test', conclusion: 'success', slug: 'other-app' },
      ],
      [
        { id: 100, suite: 10, workflow: 7 },
        { id: 200, suite: 20, workflow: 8 },
      ]
    );
    expect(value.summary.state).toBe('red');
    expect(value.units.map(unit => unit.unit.id)).toEqual(['1', '2', '3', '4']);
  });
});

test('workflow-run approval enumeration includes later enterprise pages', async () => {
  const seen: string[] = [];
  const response = await handleGithubOperation(
    {
      ...checksRequest,
      ref: { ...checksRequest.ref, repo: { host: 'ghe.example.test', path: 'owner/repo' } },
    },
    {
      token: 'token',
      fetch: async input => {
        const url = String(input);
        seen.push(url);
        if (url.includes('/pulls/')) return json({ head: { sha: 'head' }, base: { ref: 'main' } });
        if (url.endsWith('/branches/main')) return json({});
        if (url.includes('/rules/branches/')) return json([]);
        if (url.includes('/check-runs')) return json({ check_runs: [] });
        if (url.includes('/statuses')) return json([]);
        const run = {
          id: 100,
          head_sha: 'head',
          check_suite_id: 10,
          workflow_id: 1,
          event: 'push',
          head_branch: 'main',
          run_attempt: 1,
          status: 'completed',
          conclusion: 'success',
        };
        return json({
          total_count: 101,
          workflow_runs: url.endsWith('page=1')
            ? Array.from({ length: 100 }, (_, id) => ({ ...run, id }))
            : [{ ...run, conclusion: 'action_required' }],
        });
      },
    }
  );
  expect(response).toMatchObject({
    ok: true,
    result: { value: { approvalPending: true, summary: { state: 'none' } } },
  });
  expect(seen).toContain(
    'https://ghe.example.test/api/v3/repos/owner/repo/actions/runs?head_sha=head&per_page=100&page=2'
  );
});

test('empty-response mode is explicit and never disables existing JSON validation', async () => {
  const { githubRequest } = await import('@archon/core/github-auth/github-client');
  const fetch = async () => new Response(null, { status: 201 });
  await expect(githubRequest(fetch, 'token', 'https://api.github.com/test')).rejects.toThrow(
    'invalid JSON'
  );
  expect(
    await githubRequest(fetch, 'token', 'https://api.github.com/test', {}, undefined, 'empty')
  ).toBeUndefined();
});

describe('GitHub forge origins', () => {
  test.each([
    [
      'http://GHES.example.test:8080/',
      'ghes.example.test:8080',
      'http://ghes.example.test:8080/api/v3',
      'http://ghes.example.test:8080/api/graphql',
    ],
    [
      'http://ghes.example.test:80',
      'ghes.example.test:80',
      'http://ghes.example.test/api/v3',
      'http://ghes.example.test/api/graphql',
    ],
    [
      'http://ghes.example.test:8080',
      'ghes.example.test:08080',
      'http://ghes.example.test:8080/api/v3',
      'http://ghes.example.test:8080/api/graphql',
    ],
    [
      'http://ghes.example.test:80',
      'ghes.example.test',
      'http://ghes.example.test/api/v3',
      'http://ghes.example.test/api/graphql',
    ],
    [
      'https://ghes.example.test:443',
      'ghes.example.test:443',
      'https://ghes.example.test/api/v3',
      'https://ghes.example.test/api/graphql',
    ],
    [
      'http://ghes.example.test:8080',
      'GHES.EXAMPLE.TEST:8080',
      'http://ghes.example.test:8080/api/v3',
      'http://ghes.example.test:8080/api/graphql',
    ],
    [
      'https://ghes.example.test:8443',
      'ghes.example.test:8443',
      'https://ghes.example.test:8443/api/v3',
      'https://ghes.example.test:8443/api/graphql',
    ],
    [
      'http://ghes.example.test:443',
      'ghes.example.test:443',
      'http://ghes.example.test:443/api/v3',
      'http://ghes.example.test:443/api/graphql',
    ],
    [
      'http://github.com:8080',
      'github.com',
      'https://api.github.com',
      'https://api.github.com/graphql',
    ],
    [
      'http://other.example.test:8080',
      'ghes.example.test:8080',
      'https://ghes.example.test:8080/api/v3',
      'https://ghes.example.test:8080/api/graphql',
    ],
    [
      'http://ghes.example.test:8080',
      'ghes.example.test:8443',
      'https://ghes.example.test:8443/api/v3',
      'https://ghes.example.test:8443/api/graphql',
    ],
    [
      '',
      'ghes.example.test',
      'https://ghes.example.test/api/v3',
      'https://ghes.example.test/api/graphql',
    ],
    [
      'http://ghes.example.test:8080',
      'github.com',
      'https://api.github.com',
      'https://api.github.com/graphql',
    ],
  ])('routes REST and GraphQL with GITHUB_URL=%s for %s', async (origin, host, rest, graphql) => {
    const previous = process.env.GITHUB_URL;
    process.env.GITHUB_URL = origin;
    try {
      const repo = { host, path: 'owner/repo' };
      const calls: { url: string; authorization: string | null }[] = [];
      const fetch = async (input: string | URL | Request, init?: RequestInit) => {
        calls.push({
          url: String(input),
          authorization: new Headers(init?.headers).get('authorization'),
        });
        return Response.json(
          init?.method === 'POST'
            ? {
                data: {
                  repository: {
                    pullRequest: {
                      reviewThreads: {
                        pageInfo: { hasNextPage: false, endCursor: null },
                        nodes: [],
                      },
                    },
                  },
                },
              }
            : []
        );
      };
      expect(
        await handleGithubOperation(
          { operationId: 'labels', op: 'repo.labels.list', repo },
          { token: 'selected-token', fetch }
        )
      ).toMatchObject({ ok: true });
      expect(
        await handleGithubOperation(
          { operationId: 'threads', op: 'pr.threads', ref: { repo, number: 1 } },
          { token: 'selected-token', fetch }
        )
      ).toMatchObject({ ok: true });
      expect(calls).toEqual([
        {
          url: `${rest}/repos/owner/repo/labels?per_page=100&page=1`,
          authorization: 'Bearer selected-token',
        },
        { url: graphql, authorization: 'Bearer selected-token' },
      ]);
    } finally {
      if (previous === undefined) delete process.env.GITHUB_URL;
      else process.env.GITHUB_URL = previous;
    }
  });

  test.each(['owner/../repo', 'owner/.git', 'owner/..git', 'owner/...git'])(
    'invalid repository path %s fails before shared and head-repository consumers fetch',
    async path => {
      let calls = 0;
      const fetch = async () => {
        calls++;
        throw new Error('Invalid repository must not fetch');
      };
      const repo = { host: 'ghes.example.test:8080', path };
      const baseRepo = { ...repo, path: 'valid/repo' };
      const operationId = 'invalid-path';
      const requests = [
        { operationId, op: 'repo.labels.list', repo },
        { operationId, op: 'pr.threads', ref: { repo, number: 1 } },
        {
          operationId,
          op: 'pr.view',
          selector: { kind: 'head', repo: baseRepo, headRepo: repo, head: 'feature' },
        },
        {
          operationId,
          op: 'pr.create',
          repo: baseRepo,
          headRepo: repo,
          head: 'feature',
          headRevision: 'a'.repeat(40),
          base: 'dev',
          title: 'title',
          body: '',
          draft: false,
        },
      ] satisfies ForgeRequest[];
      for (const request of requests) {
        const response = await handleGithubOperation(request, {
          token: 'selected-token',
          fetch,
        });
        expect(response).toMatchObject({
          ok: false,
          error: { kind: 'invalid_request', message: expect.stringContaining('repository path') },
        });
      }
      expect(calls).toBe(0);
    }
  );
});

test('invalid configured GitHub origins fail before sending a credential', async () => {
  const previous = process.env.GITHUB_URL;
  process.env.GITHUB_URL = 'http://user:private@ghes.example.test:8080';
  try {
    let calls = 0;
    const fetch = async () => {
      calls++;
      return Response.json({});
    };
    const repo = { host: 'ghes.example.test:8080', path: 'owner/repo' };
    for (const request of [
      { operationId: 'labels', op: 'repo.labels.list', repo },
      { operationId: 'threads', op: 'pr.threads', ref: { repo, number: 1 } },
      {
        operationId: 'create',
        op: 'repo.label.ensure',
        repo,
        name: 'queued',
        color: 'abcdef',
        description: '',
      },
    ] satisfies ForgeRequest[]) {
      const response = await handleGithubOperation(request, { token: 'selected-token', fetch });
      expect(response).toMatchObject({
        ok: false,
        error: { message: expect.stringContaining('GITHUB_URL') },
      });
      expect(JSON.stringify(response)).not.toContain('private');
    }
    expect(calls).toBe(0);
  } finally {
    if (previous === undefined) delete process.env.GITHUB_URL;
    else process.env.GITHUB_URL = previous;
  }
});

test('dispatch resolves HTTPS default ports through exact or bare host claims', async () => {
  const host = 'ghes.example.test';
  const discovery = await discoverPlugins({
    config: {
      plugins: [
        {
          plugin: 'github',
          command: process.execPath,
          args: [resolve(import.meta.dir, 'plugin.ts')],
        },
      ],
      hosts: { [host]: 'github', [`${host}:443`]: 'github' },
      scanPath: false,
    },
    env: {},
  });
  const plugin = discovery.plugins[0];
  for (const byHost of [
    new Map([[host, plugin]]),
    new Map([[`${host}:443`, plugin]]),
    new Map([
      [`${host}:443`, plugin],
      [host, { ...plugin, metadata: { ...plugin.metadata, name: 'bare', capabilities: [] } }],
    ]),
  ]) {
    const result = await dispatchForge(
      { operationId: 'default-port', op: 'resolve', remote: `https://${host}:443/team/repo.git` },
      { discovery: { ...discovery, byHost }, env: {} }
    );
    expect(result.plugin).toEqual({ name: 'github', version: '1' });
    expect(result.response).toMatchObject({
      ok: true,
      result: {
        op: 'resolve',
        value: { kind: 'resolved', repo: { host: `${host}:443`, path: 'team/repo' } },
      },
    });
    if (
      !result.response.ok ||
      result.response.result.op !== 'resolve' ||
      result.response.result.value.kind !== 'resolved'
    )
      throw new Error('Expected resolved repository');
    expect(result.response.result.value.repo.claimHost).toEqual(
      byHost.has(`${host}:443`) ? undefined : host
    );
    expect(result.response.result.value.repo.hostClaim).toBeUndefined();
    const qualified = await dispatchForge(
      {
        operationId: 'qualified-port',
        op: 'repo.labels.list',
        repo: JSON.parse(JSON.stringify(result.response.result.value.repo)),
      },
      { discovery: { ...discovery, byHost }, env: { GH_TOKEN: '' } }
    );
    expect(qualified.plugin).toEqual({ name: 'github', version: '1' });
    expect(qualified.response).toMatchObject({ ok: false, error: { kind: 'no_credential' } });
  }
  for (const remote of [
    `http://${host}:80/team/repo.git`,
    `http://${host}:443/team/repo.git`,
    `https://${host}:8443/team/repo.git`,
    `ssh://git@${host}:443/team/repo.git`,
  ]) {
    const result = await dispatchForge(
      { operationId: 'unclaimed-port', op: 'resolve', remote },
      { discovery: { ...discovery, byHost: new Map([[host, plugin]]) }, env: {} }
    );
    expect(result.plugin).toBeNull();
    expect(result.response).toMatchObject({
      ok: true,
      result: { op: 'resolve', value: { kind: 'none', forge: 'none' } },
    });
  }
  const qualified = await dispatchForge(
    {
      operationId: 'qualified-port',
      op: 'repo.labels.list',
      repo: { host: `${host}:443`, path: 'team/repo' },
    },
    { discovery: { ...discovery, byHost: new Map([[host, plugin]]) }, env: {} }
  );
  expect(qualified.plugin).toBeNull();
  expect(qualified.response).toMatchObject({ ok: false, error: { kind: 'no_plugin_for_host' } });
});

test('dispatch resolves only claimed GitHub remotes', async () => {
  const host = 'ghes.example.test:8080';
  const discovery = await discoverPlugins({
    config: {
      plugins: [
        {
          plugin: 'github',
          command: process.execPath,
          args: [resolve(import.meta.dir, 'plugin.ts')],
        },
      ],
      hosts: {
        [host]: 'github',
      },
      scanPath: false,
    },
    env: {},
  });
  for (const [remote, expectedHost] of [
    [`http://GHES.example.test:8080/team/repo.git`, host],
    [`https://${host}/team/repo.git`, host],
    [`ssh://git@${host}/team/repo.git`, host],
    ['git@github.com:team/repo.git', 'github.com'],
    [' git@github.com:team/repo.git', 'github.com'],
    ['git+ssh://git@github.com/team/repo.git', 'github.com'],
    ['ssh+git://git@github.com/team/repo.git', 'github.com'],
    ['git@ssh.github.com:team/repo.git', 'github.com'],
    ['ssh://git@SSH.GitHub.COM:443/team/repo.git', 'github.com'],
  ]) {
    const result = await dispatchForge(
      { operationId: 'resolve-dispatch', op: 'resolve', remote },
      { discovery, env: {} }
    );
    expect(result.response).toMatchObject({
      ok: true,
      result: {
        op: 'resolve',
        value: {
          kind: 'resolved',
          forge: 'github',
          repo: { host: expectedHost, path: 'team/repo' },
        },
      },
    });
    expect(result.plugin).toEqual({ name: 'github', version: '1' });
  }
  for (const remote of [
    'http://unclaimed.example.test:8080/team/repo.git',
    'http://ghes.example.test:9090/team/repo.git',
  ]) {
    const unclaimed = await dispatchForge(
      { operationId: 'unclaimed', op: 'resolve', remote },
      { discovery, env: {} }
    );
    expect(unclaimed.plugin).toBeNull();
    expect(unclaimed.response).toMatchObject({
      ok: true,
      result: { op: 'resolve', value: { kind: 'none', forge: 'none' } },
    });
  }
});

test("an exact host claim wins plugin and credential selection over the plugin's own alias", async () => {
  const discovery = await discoverPlugins({
    config: {
      plugins: [
        {
          plugin: 'github',
          command: process.execPath,
          args: [resolve(import.meta.dir, 'plugin.ts')],
        },
      ],
      hosts: {
        'ssh.github.com:443': { plugin: 'github', token_env: 'SSH_TOKEN' },
        'github.com': { plugin: 'github', token_env: 'GH_TOKEN' },
      },
      scanPath: false,
    },
    env: {},
  });
  const repo = { host: 'github.com', path: 'owner/repo' };
  for (const [request, subject] of [
    [
      {
        operationId: 'alias-ssh',
        op: 'resolve',
        remote: 'ssh://git@ssh.github.com:443/owner/repo.git',
      },
      undefined,
    ],
    [
      {
        operationId: 'alias-web',
        op: 'resolve',
        remote: 'https://ssh.github.com:443/owner/repo/pull/42',
        web: true,
      },
      { kind: 'pr', number: 42 },
    ],
  ] as const) {
    const resolved = await dispatchForge(request, { discovery, env: {} });
    expect(resolved.plugin).toEqual({ name: 'github', version: '1' });
    expect(resolved.response).toMatchObject({
      ok: true,
      result: {
        op: 'resolve',
        value: { kind: 'resolved', forge: 'github', repo, ...(subject ? { subject } : {}) },
      },
    });
    // No credential is set, so the preflight refuses before the plugin runs and names the
    // variable the exact claim configures.
    expect(
      await checkForgeAccess(
        { remote: request.remote, operations: ['repo.labels.list'] },
        { discovery, env: {} }
      )
    ).toMatchObject({
      ok: false,
      error: { kind: 'no_credential' },
      remedy: expect.stringContaining('SSH_TOKEN'),
    });
  }
  expect(
    await checkForgeAccess(
      { remote: 'git@github.com:owner/repo.git', operations: ['repo.labels.list'] },
      { discovery, env: {} }
    )
  ).toMatchObject({
    ok: false,
    error: { kind: 'no_credential' },
    // `GH_TOKEN` is configured here, and setting it beside App credentials stops the server.
    remedy: expect.stringMatching(/only on an install with no GitHub App, set `GH_TOKEN`/),
  });
});

describe('temporary failures are told apart by status, header or error type', () => {
  const repo = { host: 'github.com', path: 'archon/test' };
  const view = {
    operationId: 'view',
    op: 'pr.view',
    selector: { kind: 'number', ref: { repo, number: 42 } },
  } satisfies ForgeRequest;
  const search = {
    operationId: 'search',
    op: 'workitem.search',
    repo,
    text: 'retry backoff',
  } satisfies ForgeRequest;
  const answer = (status: number, headers: Record<string, string> = {}): Response =>
    Response.json({ message: 'You have exceeded a secondary rate limit.' }, { status, headers });

  test.each([
    ['a 503', view, () => answer(503), 'unavailable'],
    ['a 429', view, () => answer(429), 'rate_limited'],
    [
      'a search 403 with retry-after',
      search,
      () => answer(403, { 'retry-after': '60' }),
      'rate_limited',
    ],
    [
      'a search 403 with an exhausted limit',
      search,
      () => answer(403, { 'x-ratelimit-remaining': '0' }),
      'rate_limited',
    ],
    // Without a header only the message says "rate limit", and prose is not read.
    ['a 403 with neither header', search, () => answer(403), 'authorization'],
    [
      'a 403 with quota left',
      view,
      () => answer(403, { 'x-ratelimit-remaining': '4999' }),
      'authorization',
    ],
  ] as const)('%s is %s, asked once', async (_name, request, reply, kind) => {
    let calls = 0;
    const response = await handleGithubOperation(request, {
      token: 'token',
      fetch: async () => {
        calls++;
        return reply();
      },
    });
    expect(response).toMatchObject({ ok: false, error: { kind, status: reply().status } });
    // The host owns the retry, so the plugin asks GitHub once per request it makes.
    expect(calls).toBe(request.op === 'workitem.search' ? 2 : 1);
  });

  test('no answer at all is unavailable', async () => {
    const response = await handleGithubOperation(view, {
      token: 'token',
      fetch: async () => {
        throw new TypeError('connection lost');
      },
    });
    expect(response).toEqual({
      operationId: 'view',
      ok: false,
      error: { kind: 'unavailable', message: 'GitHub API request failed' },
    });
  });

  test('a GraphQL RATE_LIMITED error is rate limited', async () => {
    const response = await handleGithubOperation(
      { operationId: 'threads', op: 'pr.threads', ref: { repo, number: 42 } },
      {
        token: 'token',
        fetch: async () =>
          Response.json({ errors: [{ type: 'RATE_LIMITED', message: 'API rate limit exceeded' }] }),
      }
    );
    expect(response).toMatchObject({ ok: false, error: { kind: 'rate_limited' } });
  });
});

describe('a rate limit carries when it ends, from its headers', () => {
  const receivedAt = Date.parse('2026-12-08T12:00:00.000Z');
  const headers =
    (values: Record<string, string>) =>
    (name: string): string | undefined =>
      values[name];

  test.each([
    [
      'retry-after wins over the quota reset',
      { 'retry-after': '60', 'x-ratelimit-reset': String(receivedAt / 1000 + 3600) },
      '2026-12-08T12:01:00.000Z',
    ],
    [
      'the quota reset alone',
      { 'x-ratelimit-reset': String(receivedAt / 1000 + 3600) },
      '2026-12-08T13:00:00.000Z',
    ],
    ['a reset already past', { 'x-ratelimit-reset': String(receivedAt / 1000 - 1) }, undefined],
    ['a retry-after of zero', { 'retry-after': '0' }, undefined],
    ['neither header', {}, undefined],
  ] as const)('%s', (_name, values, expected) => {
    expect(rateLimitRetryAt(headers(values), receivedAt)).toBe(expected);
  });

  test('a rate-limited answer reports retryAt, and another kind none', async () => {
    const reset = Math.floor(Date.now() / 1000) + 3600;
    const view = {
      operationId: 'view',
      op: 'pr.view',
      selector: { kind: 'number', ref: { repo: { host: 'github.com', path: 'a/b' }, number: 1 } },
    } satisfies ForgeRequest;
    const answer = (status: number) => async (): Promise<Response> =>
      Response.json(
        { message: 'limited' },
        { status, headers: { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': String(reset) } }
      );
    expect(await handleGithubOperation(view, { token: 't', fetch: answer(403) })).toMatchObject({
      ok: false,
      error: { kind: 'rate_limited', retryAt: new Date(reset * 1000).toISOString() },
    });
    const missing = await handleGithubOperation(view, { token: 't', fetch: answer(404) });
    expect(missing).toMatchObject({ ok: false, error: { kind: 'not_found' } });
    expect(missing.ok ? undefined : missing.error.retryAt).toBeUndefined();
  });
});
