import { afterAll, beforeAll, describe, expect, mock, spyOn, test } from 'bun:test';
import type { Mock } from 'bun:test';
import { fetchCommentHistory, hasMention, stripMention } from './webhook-intake';
import type { GitHubApi } from './conversation-api';
import * as log from './log';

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

type ListComments = GitHubApi['listComments'];

function makeListCommentsMock(data: Awaited<ReturnType<ListComments>> = []): Mock<ListComments> {
  return mock(async () => data);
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
    const api = { listComments } as unknown as GitHubApi;
    return fetchCommentHistory((_owner, _repo, call) => call(api), 'owner', 'repo', 123);
  }

  test('formats the comments as they come, in full, and names a missing author unknown', async () => {
    const long = 'a'.repeat(5000);
    const listComments = makeListCommentsMock([
      { author: 'user1', body: long },
      { author: null, body: 'Second comment' },
      { author: 'helper[bot]', body: '' },
    ]);
    expect(await fetchHistory(listComments)).toEqual([
      `user1: ${long}`,
      'unknown: Second comment',
      'helper[bot]: ',
    ]);
    expect(listComments).toHaveBeenCalledWith({ owner: 'owner', repo: 'repo', issue_number: 123 });
  });

  test('should return empty array on API error', async () => {
    const history = await fetchHistory(
      makeListCommentsMock().mockRejectedValue(new Error('API rate limit exceeded'))
    );

    expect(history).toEqual([]);
  });
});
