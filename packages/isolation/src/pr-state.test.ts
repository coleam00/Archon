import { describe, test, expect, mock } from 'bun:test';

const mockLogger = {
  fatal: mock(() => undefined),
  error: mock(() => undefined),
  warn: mock(() => undefined),
  info: mock(() => undefined),
  debug: mock(() => undefined),
  trace: mock(() => undefined),
  child: mock(() => mockLogger),
};
mock.module('@archon/paths', () => ({
  createLogger: mock(() => mockLogger),
}));

interface ExecResult {
  stdout: string;
  stderr: string;
}

// The GITHUB_URL readGitHubHost() sees; unset means github.com only.
let githubUrl: string | undefined;
// readGitHubHost() for a bare origin: the host it names, or github.com when unset.
function testGitHubHost(): { host: string; webUrl: string } {
  const web = new URL(githubUrl ?? 'https://github.com');
  return { host: web.host, webUrl: web.origin };
}

const mockExecFileAsync = mock(
  (_cmd: string, _args: string[]): Promise<ExecResult> =>
    Promise.resolve({ stdout: '', stderr: '' })
);
mock.module('@archon/git', () => ({
  RemoteUnreadableError: class RemoteUnreadableError extends Error {},
  unlockWorktreeCommand: mock(() => 'git worktree unlock'),
  fetchBaseBranch: mock(async () => 'main'),
  fetchBranch: mock(async () => undefined),
  mergeBase: mock(async () => null),
  commitOf: mock(async () => undefined),
  isAncestor: mock(async () => false),
  removeSafeDirectory: mock(async () => undefined),
  execFileAsync: mockExecFileAsync,
  toRepoPath: (p: string) => p,
  toBranchName: (b: string) => b,
  GITHUB_COM_HOST: { host: 'github.com', webUrl: 'https://github.com' },
  readGitHubHost: () => testGitHubHost(),
}));

import { getPrState, getPrsForCommit, type PrLookup } from './pr-state';
import { afterEach } from 'bun:test';
import { toBranchName, toRepoPath } from '@archon/git';

afterEach(() => {
  githubUrl = undefined;
});

const REPO = toRepoPath('/workspace/repo');
const BRANCH = toBranchName('feature-branch');

function setupGhResponse(remoteUrl: string, ghStdout: string | Error): void {
  mockExecFileAsync.mockReset();
  mockExecFileAsync.mockImplementation((cmd: string, args: string[]) => {
    if (cmd === 'git') return Promise.resolve({ stdout: remoteUrl, stderr: '' });
    if (cmd === 'gh') {
      if (ghStdout instanceof Error) return Promise.reject(ghStdout);
      return Promise.resolve({ stdout: openOnly(ghStdout, args), stderr: '' });
    }
    return Promise.resolve({ stdout: '', stderr: '' });
  });
}

// `gh pr list --state open` lists only the open PRs of a readable payload, as gh does.
function openOnly(stdout: string, args: string[]): string {
  if (args.join(' ').includes('--state open') === false) return stdout;
  try {
    const parsed: unknown = JSON.parse(stdout);
    if (!Array.isArray(parsed)) return stdout;
    return JSON.stringify(
      parsed.filter(pr => typeof pr === 'object' && pr !== null && pr.state === 'OPEN')
    );
  } catch {
    return stdout;
  }
}

describe('getPrState', () => {
  test.each<[string, PrLookup]>([
    ['[{"state":"MERGED","headRefOid":"abc123"}]', { state: 'MERGED', headSha: 'abc123' }],
    ['[{"state":"OPEN","headRefOid":"abc123"}]', { state: 'OPEN', headSha: 'abc123' }],
    ['[{"state":"CLOSED","headRefOid":"abc123"}]', { state: 'CLOSED', headSha: 'abc123' }],
    ['[]', { state: 'NONE' }],
  ])('reads %s as %j', async (payload, expected) => {
    setupGhResponse('https://github.com/owner/repo.git', payload);
    expect(await getPrState(BRANCH, REPO)).toEqual(expected);
  });

  test.each([
    '{}',
    '[{}]',
    '[{"state":"MERGED"}]',
    '[{"state":"MERGED","headRefOid":42}]',
    'error: not logged into github.com\n[]',
  ])('returns UNAVAILABLE for unreadable branch response %s', async payload => {
    setupGhResponse('https://github.com/owner/repo.git', payload);
    expect(await getPrState(BRANCH, REPO)).toEqual({ state: 'UNAVAILABLE' });
  });

  // A failed lookup is not "no PR": cleanup must keep and report the branch rather
  // than treat it as settled unmerged work.
  test.each([
    Object.assign(new Error('spawn gh ENOENT'), { code: 'ENOENT' }),
    Object.assign(new Error('gh: authentication required'), { code: 'ERR_CMD_FAILED' }),
  ])('returns UNAVAILABLE when gh fails: $message', async error => {
    setupGhResponse('https://github.com/owner/repo.git', error);
    expect(await getPrState(BRANCH, REPO)).toEqual({ state: 'UNAVAILABLE' });
  });

  test.each([
    ['https://user:secret@github.com/owner/repo.git', 'github.com/owner/repo'],
    ['ssh://user:secret@github.com/owner/repo.git', 'github.com/owner/repo'],
    ['secret@github.com:owner/repo.git', 'github.com/owner/repo'],
  ])('omits remote credentials from the branch selector: %s', async (remote, selector) => {
    setupGhResponse(remote, '[]');
    expect(await getPrState(BRANCH, REPO)).toEqual({ state: 'NONE' });
    expect(mockExecFileAsync.mock.calls[1][1]).toContain(selector);
    expect(JSON.stringify(mockExecFileAsync.mock.calls[1])).not.toContain('secret');
  });

  test.each(['remote', 'query', 'unreadable', 'malformed', 'unsupported'] as const)(
    'omits credentials and response bodies from branch logs at %s',
    async stage => {
      mockLogger.debug.mockClear();
      mockLogger.warn.mockClear();
      const remote = `https://user:secret@${stage === 'unsupported' ? 'github.com.example.org' : 'github.com'}/owner/repo.git`;
      const error = Object.assign(new Error(`command failed: ${remote}`), { code: 1 });
      setupGhResponse(
        remote,
        stage === 'query' ? error : stage === 'unreadable' ? '[{"state":"secret"}]' : 'secret'
      );
      if (stage === 'remote') mockExecFileAsync.mockRejectedValue(error);
      expect(await getPrState(BRANCH, REPO)).toEqual({
        state: stage === 'unsupported' ? 'NONE' : 'UNAVAILABLE',
      });
      const logs: unknown[] = [...mockLogger.debug.mock.calls, ...mockLogger.warn.mock.calls];
      expect(logs.length).toBeGreaterThan(0);
      expect(
        JSON.stringify(logs, (_key, value: unknown) =>
          value instanceof Error ? { ...value, message: value.message } : value
        )
      ).not.toContain('secret');
    }
  );

  test.each(['https://gitlab.com/owner/repo.git', 'https://github.com.example.org/owner/repo'])(
    'neither lookup asks gh about the unsupported remote %s',
    async remoteUrl => {
      setupGhResponse(remoteUrl, '[{"state":"MERGED","headRefOid":"abc123"}]');
      expect(await getPrState(BRANCH, REPO)).toEqual({ state: 'NONE' });
      expect(await getPrsForCommit('a'.repeat(40), REPO)).toEqual({ state: 'NONE' });
      expect(mockExecFileAsync.mock.calls.filter(([cmd]) => cmd === 'gh')).toHaveLength(0);
    }
  );

  test('asks the GitHub Enterprise Server that GITHUB_URL names about a remote on it', async () => {
    githubUrl = 'https://ghe.example.com';
    setupGhResponse(
      'deploy@ghe.example.com:owner/repo.git',
      '[{"state":"MERGED","headRefOid":"abc123"}]'
    );
    expect(await getPrState(BRANCH, REPO)).toEqual({ state: 'MERGED', headSha: 'abc123' });
    expect(mockExecFileAsync).toHaveBeenCalledWith(
      'gh',
      expect.arrayContaining(['--repo', 'ghe.example.com/owner/repo']),
      expect.any(Object)
    );
  });

  test.each([
    ['https://github.com/owner/repo.git', 'github.com/owner/repo'],
    ['git@github.com:owner/repo.git', 'github.com/owner/repo'],
    ['https://github.com/owner/repo?tab=readme', 'github.com/owner/repo'],
    ['https://github.com/owner/%72epo.git#readme', 'github.com/owner/repo'],
  ])('asks about %s by the selector %s', async (remote, selector) => {
    setupGhResponse(remote, '[{"state":"MERGED","headRefOid":"abc123"}]');
    expect(await getPrState(BRANCH, REPO)).toEqual({ state: 'MERGED', headSha: 'abc123' });
    const ghCalls = mockExecFileAsync.mock.calls.filter(([cmd]) => cmd === 'gh');
    for (const [, args] of ghCalls) expect(args).toContain(selector);
    // Without `--state all`, gh lists only open pull requests and a merged one reads as none.
    expect(ghCalls.map(([, args]) => args.join(' ')).join('\n')).toContain('--state all');
  });

  // gh lists the newest PR first, so a newer closed PR under the same head name would
  // hide an older one that is still in review.
  test('an open PR wins over a newer closed PR for the same head name', async () => {
    setupGhResponse(
      'https://github.com/owner/repo.git',
      '[{"state":"CLOSED","headRefOid":"newer"},{"state":"OPEN","headRefOid":"older"}]'
    );
    expect(await getPrState(BRANCH, REPO)).toEqual({ state: 'OPEN', headSha: 'older' });
  });

  test.each([
    ['https://github.com/group/sub/repo', undefined],
    ['https://github.com/owner/re%2Fpo', undefined],
    ['git@github.com:owner/repo#staging.git', undefined],
    ['https://github.com:8443/owner/repo', undefined],
    ['http://ghe.example.com/owner/repo', 'https://ghe.example.com'],
    ['git@ghe.example.com:owner/repo.git', 'https://ghe.example.com:8443'],
    ['git@ghe.example.com:owner/repo.git', 'http://ghe.example.com'],
  ])(
    'reads %s on a GitHub host it cannot ask about as unavailable, not as no PR',
    async (remote, configured) => {
      githubUrl = configured;
      setupGhResponse(remote, '[]');
      expect(await getPrState(BRANCH, REPO)).toEqual({ state: 'UNAVAILABLE' });
      expect(await getPrsForCommit('a'.repeat(40), REPO)).toEqual({ state: 'UNAVAILABLE' });
      expect(mockExecFileAsync.mock.calls.filter(([cmd]) => cmd === 'gh')).toHaveLength(0);
    }
  );

  test('queries the custom remote when provided', async () => {
    setupGhResponse(
      'https://github.com/owner/upstream.git',
      '[{"state":"MERGED","headRefOid":"abc123"}]'
    );
    expect(await getPrState(BRANCH, REPO, undefined, 'upstream')).toEqual({
      state: 'MERGED',
      headSha: 'abc123',
    });
    expect(mockExecFileAsync).toHaveBeenCalledWith(
      'git',
      ['-C', REPO, 'remote', 'get-url', 'upstream'],
      expect.any(Object)
    );
  });

  test('uses cache on subsequent lookups for same branch', async () => {
    setupGhResponse(
      'https://github.com/owner/repo.git',
      '[{"state":"MERGED","headRefOid":"abc123"}]'
    );
    const cache = new Map<string, PrLookup>();
    const first = await getPrState(BRANCH, REPO, cache);
    const callsAfterFirst = mockExecFileAsync.mock.calls.length;
    const second = await getPrState(BRANCH, REPO, cache);
    expect(first).toEqual({ state: 'MERGED', headSha: 'abc123' });
    expect(second).toEqual({ state: 'MERGED', headSha: 'abc123' });
    expect(mockExecFileAsync.mock.calls.length).toBe(callsAfterFirst);
  });

  // The scheduled cleanup sweep shares one cache across every registered repository,
  // where the same branch name is two different PRs.
  test('does not reuse cached evidence across remotes or repositories', async () => {
    const cache = new Map<string, PrLookup>();
    setupGhResponse(
      'https://github.com/owner/repo.git',
      '[{"state":"MERGED","headRefOid":"abc123"}]'
    );
    expect(await getPrState(BRANCH, REPO, cache)).toEqual({ state: 'MERGED', headSha: 'abc123' });
    setupGhResponse(
      'https://github.com/owner/upstream.git',
      '[{"state":"OPEN","headRefOid":"def456"}]'
    );
    expect(await getPrState(BRANCH, REPO, cache, 'upstream')).toEqual({
      state: 'OPEN',
      headSha: 'def456',
    });
    expect(await getPrState(BRANCH, toRepoPath('/workspace/other-repo'), cache)).toEqual({
      state: 'OPEN',
      headSha: 'def456',
    });
    expect(await getPrState(BRANCH, REPO, cache)).toEqual({ state: 'MERGED', headSha: 'abc123' });
  });
});

const COMMIT = 'a'.repeat(40);
const HEAD = 'b'.repeat(40);
const mergedPr = {
  state: 'closed',
  merged_at: '2026-01-01T00:00:00Z',
  head: { sha: HEAD },
  base: { repo: { full_name: 'owner/repo' } },
};

function setupCommitResponse(
  payload: unknown = [[mergedPr]],
  failure?: 'remote' | 'repository' | 'commit' | 'pulls',
  error = new Error('lookup failed'),
  remoteUrl = 'git@github.com:owner/repo.git',
  commitPayload: unknown = {
    data: { repository: { object: { __typename: 'Commit', oid: COMMIT } } },
  }
): void {
  mockExecFileAsync.mockReset().mockImplementation(async (cmd, args) => {
    let stage = 'pulls';
    if (cmd === 'git') stage = 'remote';
    else if (args[0] === 'repo') stage = 'repository';
    else if (args.includes('graphql')) stage = 'commit';
    if (stage === failure) throw error;
    const outputs: Record<string, unknown> = {
      remote: remoteUrl,
      repository: { nameWithOwner: 'owner/repo' },
      commit: commitPayload,
      pulls: payload,
    };
    const output = outputs[stage];
    if (stage === 'pulls' && Array.isArray(output))
      return { stdout: output.map(page => JSON.stringify(page)).join('\n'), stderr: '' };
    return { stdout: typeof output === 'string' ? output : JSON.stringify(output), stderr: '' };
  });
}

describe('getPrsForCommit', () => {
  test('a found association skips commit inspection', async () => {
    setupCommitResponse(undefined, 'commit');
    expect(await getPrsForCommit(COMMIT, REPO)).toEqual({
      state: 'FOUND',
      prs: [{ state: 'MERGED', headSha: HEAD }],
    });
  });

  test('the subprocess projection feeds the parser for every PR state', async () => {
    setupCommitResponse();
    await getPrsForCommit(COMMIT, REPO);
    const args = mockExecFileAsync.mock.calls.find(([, args]) => args.includes('--paginate'))?.[1];
    if (!args) throw new Error('Missing commit lookup');
    const projection = args[args.indexOf('--jq') + 1];
    const proc = Bun.spawn(['jq', '-c', projection], {
      stdin: new Blob([
        JSON.stringify([
          { ...mergedPr, body: 'discarded', merged_at: null },
          { ...mergedPr, body: 'discarded', state: 'open', merged_at: null },
          { ...mergedPr, body: 'discarded' },
        ]),
      ]),
      stdout: 'pipe',
      stderr: 'pipe',
    });
    const [stdout, stderr, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    expect({ code, stderr }).toEqual({ code: 0, stderr: '' });
    expect(stdout).not.toContain('discarded');
    setupCommitResponse(stdout);
    expect(await getPrsForCommit(COMMIT, REPO)).toEqual({
      state: 'FOUND',
      prs: [
        { state: 'CLOSED', headSha: HEAD },
        { state: 'OPEN', headSha: HEAD },
        { state: 'MERGED', headSha: HEAD },
      ],
    });
  });

  test('reads all pages from the selected remote repository', async () => {
    setupCommitResponse([
      [
        { ...mergedPr, merged_at: null },
        { ...mergedPr, state: 'open', merged_at: null },
      ],
      [mergedPr],
    ]);
    expect(await getPrsForCommit(COMMIT, REPO, 'upstream')).toEqual({
      state: 'FOUND',
      prs: [
        { state: 'CLOSED', headSha: HEAD },
        { state: 'OPEN', headSha: HEAD },
        { state: 'MERGED', headSha: HEAD },
      ],
    });
    expect(mockExecFileAsync).toHaveBeenCalledWith(
      'git',
      ['-C', REPO, 'remote', 'get-url', 'upstream'],
      expect.any(Object)
    );
  });

  test('asks the GitHub Enterprise Server that GITHUB_URL names about a commit on it', async () => {
    githubUrl = 'https://ghe.example.com';
    setupCommitResponse([[]], undefined, undefined, 'https://ghe.example.com/owner/repo.git');
    expect(await getPrsForCommit(COMMIT, REPO)).toEqual({ state: 'NONE' });
    const ghCalls = mockExecFileAsync.mock.calls.filter(([cmd]) => cmd === 'gh');
    expect(ghCalls.map(([, args]) => args.slice(0, 3))).toEqual([
      ['repo', 'view', 'ghe.example.com/owner/repo'],
      ['api', '--hostname', 'ghe.example.com'],
      ['api', '--hostname', 'ghe.example.com'],
    ]);
  });

  test('omits remote credentials from the commit repository selector', async () => {
    setupCommitResponse(
      undefined,
      undefined,
      undefined,
      'https://user:secret@github.com/owner/repo.git'
    );
    expect(await getPrsForCommit(COMMIT, REPO)).toEqual({
      state: 'FOUND',
      prs: [{ state: 'MERGED', headSha: HEAD }],
    });
    expect(mockExecFileAsync.mock.calls[1][1]).toEqual([
      'repo',
      'view',
      'github.com/owner/repo',
      '--json',
      'nameWithOwner',
    ]);
  });

  test.each([
    { status: '422', missing: true, expected: 'UNKNOWN_COMMIT' },
    { status: '422', missing: false, expected: 'UNAVAILABLE' },
    { status: '401', missing: true, expected: 'UNAVAILABLE' },
  ])(
    'classifies HTTP $status with missing=$missing as $expected',
    async ({ status, missing, expected }) => {
      setupCommitResponse(
        undefined,
        'pulls',
        Object.assign(new Error('credential-bearing error'), {
          code: 1,
          stdout: JSON.stringify({ message: 'arbitrary wording', status }),
        }),
        undefined,
        { data: { repository: { object: missing ? null : { __typename: 'Commit', oid: COMMIT } } } }
      );
      expect(await getPrsForCommit(COMMIT, REPO)).toEqual({ state: expected });
    }
  );

  test.each(['empty', 'failed', 'malformed'] as const)(
    'a null Git object preserves the result of a %s association',
    async association => {
      setupCommitResponse(
        association === 'malformed' ? [[{ ...mergedPr, head: {} }]] : [[]],
        association === 'failed' ? 'pulls' : undefined,
        undefined,
        undefined,
        { data: { repository: { object: null } } }
      );
      expect(await getPrsForCommit(COMMIT, REPO)).toEqual({
        state: association === 'empty' ? 'UNKNOWN_COMMIT' : 'UNAVAILABLE',
      });
    }
  );

  test.each([
    null,
    { data: { repository: null } },
    { data: { repository: { object: {} } } },
    { data: { repository: { object: { __typename: 'Tree', oid: COMMIT } } } },
    { data: { repository: { object: { __typename: 'Commit', oid: HEAD } } } },
    { data: { repository: { object: null } }, errors: [{ type: 'FORBIDDEN' }] },
  ])('rejects incomplete or failed object inspection: %j', async payload => {
    setupCommitResponse([[]], undefined, undefined, undefined, payload);
    expect(await getPrsForCommit(COMMIT, REPO)).toEqual({ state: 'UNAVAILABLE' });
  });

  test('empty pages for an existing commit are successful absence', async () => {
    setupCommitResponse([[]]);
    expect(await getPrsForCommit(COMMIT, REPO)).toEqual({ state: 'NONE' });
  });

  test.each(
    [
      'not JSON',
      [[{ ...mergedPr, head: { sha: '--all' } }]],
      [[{ ...mergedPr, merged_at: 'invalid' }]],
      [[{ ...mergedPr, state: 'open' }]],
      [[{ ...mergedPr, base: { repo: { full_name: 'other/repo' } } }]],
      [[mergedPr], [{ state: 'closed' }]],
    ].map(payload => ({ payload }))
  )('rejects malformed or incomplete pages: $payload', async ({ payload }) => {
    setupCommitResponse(payload);
    expect(await getPrsForCommit(COMMIT, REPO)).toEqual({ state: 'UNAVAILABLE' });
  });

  test('rejects a malformed repository identity', async () => {
    setupGhResponse('https://github.com/owner/repo.git', '{"nameWithOwner":"invalid"}');
    expect(await getPrsForCommit(COMMIT, REPO)).toEqual({ state: 'UNAVAILABLE' });
  });

  test.each(['remote', 'repository', 'commit', 'pulls'] as const)(
    'a failure at %s is unavailable and logs no credentials',
    async stage => {
      mockLogger.warn.mockClear();
      setupCommitResponse(
        [[]],
        stage,
        Object.assign(new Error('https://user:secret@github.com/owner/repo'), { code: 1 })
      );
      expect(await getPrsForCommit(COMMIT, REPO)).toEqual({ state: 'UNAVAILABLE' });
      expect(mockLogger.warn).toHaveBeenCalled();
      expect(
        JSON.stringify(mockLogger.warn.mock.calls, (_key, value: unknown) =>
          value instanceof Error ? { ...value, message: value.message } : value
        )
      ).not.toContain('secret');
    }
  );
});
