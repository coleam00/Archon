import { existsSync } from 'node:fs';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { afterAll, beforeAll, describe, expect, jest, mock, spyOn, test } from 'bun:test';
import type { Mock } from 'bun:test';
import {
  buildIsolationHints,
  fetchCommentHistory,
  hasMention,
  stripMention,
} from './webhook-intake';
import type { GitHubApi, GitHubApiCall } from './types';
import * as log from './log';
import { removeTempTree } from '@archon/paths/test-utils';
import type { IsolationHints } from '@archon/isolation';

// Failure paths log at error level; keep them out of the test output.
const silentLog = { debug: mock(), info: mock(), warn: mock(), error: mock() };
let getLogSpy: ReturnType<typeof spyOn<typeof log, 'getLog'>>;
beforeAll(() => {
  getLogSpy = spyOn(log, 'getLog').mockReturnValue(
    silentLog as unknown as ReturnType<typeof log.getLog>
  );
});
afterAll(() => {
  getLogSpy.mockRestore();
});

type ListComments = GitHubApi['rest']['issues']['listComments'];

function makeListCommentsMock(
  data: Awaited<ReturnType<ListComments>>['data'] = []
): Mock<ListComments> {
  return mock(async () => ({ data }));
}

describe('bot mention detection', () => {
  test('detects and strips a mention case-insensitively, including a bare one', () => {
    expect(hasMention('@dylan please help', 'Dylan')).toBe(true);
    expect(hasMention('@DyLaN please help', 'Dylan')).toBe(true);
    expect(hasMention('@ARCHON', 'Archon')).toBe(true);
    expect(hasMention('@other-bot please help', 'Dylan')).toBe(false);
    expect(hasMention('no mention here', 'Dylan')).toBe(false);
    expect(stripMention('@DYLAN please help', 'Dylan')).toBe('please help');
  });
});

describe('fetchCommentHistory', () => {
  function fetchHistory(listComments: Mock<ListComments>): Promise<string[]> {
    const octokit = { rest: { issues: { listComments } } } as unknown as GitHubApi;
    return fetchCommentHistory((_owner, _repo, fn) => fn(octokit), 'owner', 'repo', 123);
  }

  test('should fetch and format comment history', async () => {
    const mockListComments = makeListCommentsMock([
      // API returns in desc order (newest first) because direction: 'desc'
      { user: { login: 'user3' }, body: 'Third comment' },
      { user: { login: 'user2' }, body: 'Second comment' },
      { user: { login: 'user1' }, body: 'First comment' },
    ]);

    const history = await fetchHistory(mockListComments);

    expect(mockListComments).toHaveBeenCalledWith({
      owner: 'owner',
      repo: 'repo',
      issue_number: 123,
      per_page: 20,
      sort: 'created',
      direction: 'desc',
    });

    // Should return in chronological order (oldest first) after reverse
    expect(history).toEqual([
      'user1: First comment',
      'user2: Second comment',
      'user3: Third comment',
    ]);
  });

  test('should preserve full comment content without truncation', async () => {
    const longBody = 'a'.repeat(5000);
    const history = await fetchHistory(
      makeListCommentsMock([{ user: { login: 'user1' }, body: longBody }])
    );

    expect(history).toHaveLength(1);
    expect(history[0]).toBe(`user1: ${longBody}`);
    expect(history[0]).toHaveLength(5007); // 'user1: ' (7 chars) + 5000 chars
  });

  test('should handle comments without user or body (null and undefined)', async () => {
    const history = await fetchHistory(
      makeListCommentsMock([
        { user: null, body: 'Comment without user' },
        { user: { login: 'user1' }, body: null },
        { user: { login: 'user2' } }, // body property not present (undefined)
      ])
    );

    // Reversed from desc order, handles null user, null body, and undefined body
    expect(history).toEqual(['user2: ', 'user1: ', 'unknown: Comment without user']);
  });

  test('should return empty array on API error', async () => {
    const history = await fetchHistory(
      makeListCommentsMock().mockRejectedValue(new Error('API rate limit exceeded'))
    );

    expect(history).toEqual([]);
  });
});

describe('buildIsolationHints', () => {
  const target = { owner: 'o', repo: 'r', number: 42 };
  const prHead = { commit: 'abc123def', ref: 'refs/pull/42/head' };

  // A `gh` first on PATH that records being run: whatever the lookup's outcome,
  // it must never fall back to the server's ambient `gh` login.
  let ghBin = '';
  let ghMarker = '';
  let originalPath: string | undefined;
  beforeAll(async () => {
    ghBin = await mkdtemp(join(tmpdir(), 'archon-no-gh-'));
    ghMarker = join(ghBin, 'gh-was-run');
    await writeFile(join(ghBin, 'gh'), `#!/bin/sh\ntouch "${ghMarker}"\nexit 1\n`, {
      mode: 0o755,
    });
    await writeFile(
      join(ghBin, 'gh.cmd'),
      `@echo off\r\ntype nul > "${ghMarker}"\r\nexit /b 1\r\n`
    );
    originalPath = process.env.PATH;
    process.env.PATH = `${ghBin}${delimiter}${originalPath ?? ''}`;
  });
  afterAll(async () => {
    process.env.PATH = originalPath;
    await removeTempTree(ghBin);
  });

  /** Runs a lookup and checks it never ran `gh`. */
  async function lookupWithoutGh(run: () => Promise<IsolationHints>): Promise<IsolationHints> {
    const hints = await run();
    expect(existsSync(ghMarker)).toBe(false);
    return hints;
  }

  function client(graphql: GitHubApi['graphql']): {
    callApi: GitHubApiCall;
    pullsGet: Mock<() => Promise<unknown>>;
  } {
    const pullsGet = mock(async () => ({
      data: {
        head: { ref: 'feature', sha: 'abc123def', repo: { full_name: 'o/r' } },
        base: { repo: { full_name: 'o/r' } },
      },
    }));
    const octokit = { graphql, rest: { pulls: { get: pullsGet } } } as unknown as GitHubApi;
    return { callApi: (_owner, _repo, fn) => fn(octokit), pullsGet };
  }

  function linking(numbers: number[]): GitHubApi['graphql'] {
    const nodes = numbers.map(number => ({ number }));
    return mock(async () => ({
      repository: { pullRequest: { closingIssuesReferences: { nodes } } },
    }));
  }

  test('a PR that links issues gets them and its head', async () => {
    const { callApi } = client(linking([12]));
    const hints = await lookupWithoutGh(() => buildIsolationHints(callApi, target, true));

    expect(hints.linkedIssues).toEqual([12]);
    expect(hints.prHead).toEqual(prHead);
  });

  test('a PR that links no issues gets only its head', async () => {
    const { callApi } = client(linking([]));
    silentLog.warn.mockClear();
    const hints = await lookupWithoutGh(() => buildIsolationHints(callApi, target, true));

    expect(hints.linkedIssues).toBeUndefined();
    expect(hints.prHead).toEqual(prHead);
    expect(silentLog.warn).not.toHaveBeenCalled();
  });

  test('a failed linked-issue lookup is logged with its status and the PR head is still read', async () => {
    const failure = Object.assign(new Error('Resource not accessible by integration'), {
      status: 403,
    });
    const { callApi } = client(
      mock(async () => {
        throw failure;
      })
    );
    silentLog.warn.mockClear();
    const hints = await lookupWithoutGh(() => buildIsolationHints(callApi, target, true));

    expect(hints.linkedIssues).toBeUndefined();
    expect(hints.prHead).toEqual(prHead);
    expect(silentLog.warn).toHaveBeenCalledWith(
      expect.objectContaining({ err: failure, status: 403, prNumber: 42 }),
      'github.pr_linked_issues_fetch_failed'
    );
  });

  test('a stalled linked-issue lookup gives up after 10 seconds and the PR head is still read', async () => {
    // Settles only when the request's signal aborts, as fetch does; without one it never does.
    const stalled = mock(
      (_query: string, parameters: Record<string, unknown>) =>
        new Promise<unknown>((_resolve, reject) => {
          const signal = (parameters.request as { signal?: AbortSignal } | undefined)?.signal;
          signal?.addEventListener('abort', () => reject(signal.reason));
        })
    );
    const { callApi, pullsGet } = client(stalled);
    silentLog.warn.mockClear();
    jest.useFakeTimers();
    try {
      const hints = await lookupWithoutGh(async () => {
        const pending = buildIsolationHints(callApi, target, true);
        jest.advanceTimersByTime(9_999);
        for (let turn = 0; turn < 20; turn++) await Promise.resolve();
        expect(pullsGet).not.toHaveBeenCalled();
        jest.advanceTimersByTime(1);
        return pending;
      });

      expect(hints.linkedIssues).toBeUndefined();
      expect(hints.prHead).toEqual(prHead);
      expect(silentLog.warn).toHaveBeenCalledWith(
        expect.objectContaining({ prNumber: 42 }),
        'github.pr_linked_issues_fetch_failed'
      );
    } finally {
      jest.useRealTimers();
    }
  });
});
