import { afterAll, beforeAll, describe, expect, mock, spyOn, test } from 'bun:test';
import type { Mock } from 'bun:test';
import { GITHUB_COM_HOST } from '@archon/git';
import { CommentDelivery } from './comment-delivery';
import { githubApi, type GitHubApi } from './conversation-api';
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

type CreateComment = GitHubApi['createComment'];

function makeCreateCommentMock(): Mock<CreateComment> {
  return mock(async () => {});
}

const unusedApi = (): GitHubApi => {
  throw new Error('No user token is configured');
};

/** PAT-mode delivery whose API calls all reach `createComment`. */
function createDelivery(
  createComment: Mock<CreateComment>,
  retryDelayMs: (attempt: number) => number = attempt => 1000 * attempt
): CommentDelivery {
  const api = { createComment } as unknown as GitHubApi;
  return new CommentDelivery({
    appMode: false,
    apiFor: unusedApi,
    callApi: (_owner, _repo, call) => call(api),
    retryDelayMs,
  });
}

describe('conversationId format', () => {
  test('should parse valid owner/repo#number format', async () => {
    const mockCreateComment = makeCreateCommentMock();

    await createDelivery(mockCreateComment).send('owner/repo#123', 'test');

    expect(mockCreateComment).toHaveBeenCalledWith({
      owner: 'owner',
      repo: 'repo',
      issue_number: 123,
      body: 'test\n\n<!-- archon-bot-response -->',
    });
  });

  test('should reject invalid conversationId format', async () => {
    const mockCreateComment = makeCreateCommentMock();

    // Invalid format (pr-42 is not a number) should return early without calling API
    await createDelivery(mockCreateComment).send('owner/repo#pr-42', 'test');
    expect(mockCreateComment).not.toHaveBeenCalled();
  });
});

const MARKER = '\n\n<!-- archon-bot-response -->';

/** The comment bodies posted, with the bot marker removed. */
function payloads(createComment: Mock<CreateComment>): string[] {
  return createComment.mock.calls.map(([params]) => {
    const { body } = params;
    expect(body.endsWith(MARKER)).toBe(true);
    return body.slice(0, -MARKER.length);
  });
}

describe('message splitting', () => {
  test('splits a long reply at its paragraph break', async () => {
    const mockCreateComment = makeCreateCommentMock();
    const first = 'a'.repeat(40000);
    const second = 'b'.repeat(30000);

    await createDelivery(mockCreateComment).send('owner/repo#123', `${first}\n\n${second}`);

    expect(payloads(mockCreateComment)).toEqual([first, second]);
  });

  // Opening-newline cases, with the payloads the old comment splitter gave.
  test.each<[string, string, string[]]>([
    [
      'one leading newline before two paragraphs',
      `\n${'a'.repeat(34000)}\n\n${'b'.repeat(34000)}`,
      [`\n${'a'.repeat(34000)}`, 'b'.repeat(34000)],
    ],
    [
      'a leading blank paragraph',
      `\n\n${'a'.repeat(34000)}\n\n${'b'.repeat(34000)}`,
      ['a'.repeat(34000), 'b'.repeat(34000)],
    ],
    [
      'a leading newline before a line that exactly fits',
      `\n${'a'.repeat(64500)}\n${'b'.repeat(1000)}`,
      ['a'.repeat(64500), 'b'.repeat(1000)],
    ],
  ])('splits %s', async (_, message, expected) => {
    const mockCreateComment = makeCreateCommentMock();

    await createDelivery(mockCreateComment).send('owner/repo#123', message);

    expect(payloads(mockCreateComment)).toEqual(expected);
  });

  test('a single line longer than the comment limit goes out in parts that each fit', async () => {
    const mockCreateComment = makeCreateCommentMock();
    const line = 'x'.repeat(150000);

    await createDelivery(mockCreateComment).send('owner/repo#123', line);

    const parts = payloads(mockCreateComment);
    expect(parts.length).toBeGreaterThan(1);
    expect(parts.every(part => part.length <= 64500)).toBe(true);
    expect(parts.join('')).toBe(line);
  });

  test('posts a reply of 65,000 characters whole and splits one of 65,001', async () => {
    const whole = makeCreateCommentMock();
    await createDelivery(whole).send('owner/repo#123', 'a'.repeat(65000));
    expect(payloads(whole)).toEqual(['a'.repeat(65000)]);

    const split = makeCreateCommentMock();
    await createDelivery(split).send('owner/repo#123', 'a'.repeat(65001));
    expect(payloads(split)).toEqual(['a'.repeat(64500), 'a'.repeat(501)]);
  });

  test('should throw error when chunk posting fails', async () => {
    const mockCreateComment = makeCreateCommentMock()
      .mockResolvedValueOnce(undefined) // First chunk succeeds
      .mockRejectedValueOnce(new Error('API rate limit exceeded')); // Second chunk fails

    // Create message that will be split into 2 chunks
    const paragraph1 = 'a'.repeat(40000);
    const paragraph2 = 'b'.repeat(30000);
    const message = `${paragraph1}\n\n${paragraph2}`;

    // Should throw with context about partial delivery
    await expect(createDelivery(mockCreateComment).send('owner/repo#123', message)).rejects.toThrow(
      /Failed to post comment chunk 2\/2/
    );

    // First chunk should have been posted
    expect(mockCreateComment).toHaveBeenCalledTimes(2);
  });
});

let fetchSpy: ReturnType<typeof spyOn<typeof globalThis, 'fetch'>>;

type FetchCall = (url: string, init?: RequestInit) => Promise<Response>;

/** Delivery through the real client whose HTTP calls go to `fetchMock`. */
function createFetchDelivery(
  fetchMock: FetchCall,
  retryDelayMs: (attempt: number) => number = () => 1
): CommentDelivery {
  fetchSpy.mockImplementation(fetchMock as unknown as typeof fetch);
  const api = githubApi(GITHUB_COM_HOST, 'token');
  return new CommentDelivery({
    appMode: false,
    apiFor: unusedApi,
    callApi: (_owner, _repo, call) => call(api),
    retryDelayMs,
  });
}

type Answer = number | [status: number, headers: Record<string, string>];

function jsonResponse(answer: Answer): Response {
  const [status, headers] = typeof answer === 'number' ? [answer, {}] : answer;
  return new Response(JSON.stringify({ message: 'repo 4291' }), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });
}

/** Answers each call with the next answer, then repeats the last one. */
function respondWith(...answers: Answer[]): Mock<FetchCall> {
  let call = 0;
  return mock<FetchCall>(async () =>
    jsonResponse(answers[Math.min(call++, answers.length - 1)] ?? 200)
  );
}

describe('retry logic', () => {
  beforeAll(() => {
    fetchSpy = spyOn(globalThis, 'fetch');
  });
  afterAll(() => {
    fetchSpy.mockRestore();
  });

  test.each<[string, Answer]>([
    ['429', 429],
    ['403 with x-ratelimit-remaining: 0', [403, { 'x-ratelimit-remaining': '0' }]],
    ['403 with retry-after', [403, { 'retry-after': '60' }]],
  ])('retries a rate-limited %s after the backoff and then posts', async (_name, answer) => {
    // Hold the backoff timer instead of running it, so the test sees whether the
    // second write waits for it. No wall time passes.
    const fetchMock = respondWith(answer, 201);
    const timer = Promise.withResolvers<{ release: () => void; ms: number | undefined }>();
    const setTimeoutSpy = spyOn(globalThis, 'setTimeout').mockImplementation(((
      release: () => void,
      ms?: number
    ) => {
      timer.resolve({ release, ms });
      return 0;
    }) as unknown as typeof setTimeout);
    try {
      const sent = createFetchDelivery(fetchMock, attempt => 1000 * attempt).send(
        'owner/repo#123',
        'test message'
      );
      const { release, ms } = await timer.promise;
      // Let every pending promise settle: a retry that did not wait would write now.
      await new Promise(resolve => setImmediate(resolve));

      expect(ms).toBe(1000);
      expect(fetchMock).toHaveBeenCalledTimes(1);

      release();
      await sent;
      expect(fetchMock).toHaveBeenCalledTimes(2);
    } finally {
      setTimeoutSpy.mockRestore();
    }
  });

  test.each<[string, Answer]>([
    ['401', 401],
    ['403', 403],
    ['403 with x-ratelimit-remaining: 4999', [403, { 'x-ratelimit-remaining': '4999' }]],
    ['404', 404],
    ['500', 500],
    ['503', 503],
    ['504', 504],
  ])('does not repeat a post answered %s', async (_name, answer) => {
    const fetchMock = respondWith(answer);
    const status = typeof answer === 'number' ? answer : answer[0];

    await expect(
      createFetchDelivery(fetchMock).send('owner/repo4291#123', 'test message')
    ).rejects.toMatchObject({ status });

    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  test('a comment stored behind a 502 is posted once and the delivery fails', async () => {
    const stored: string[] = [];
    const fetchMock = mock<FetchCall>(async (_url, init) => {
      stored.push(String(init?.body));
      return jsonResponse(502);
    });

    await expect(
      createFetchDelivery(fetchMock).send('owner/repo#123', 'test message')
    ).rejects.toMatchObject({ status: 502 });

    expect(stored).toHaveLength(1);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  test('does not repeat a post that got no response', async () => {
    const fetchMock = mock<FetchCall>(async () => {
      throw new TypeError('The network connection was lost');
    });

    await expect(
      createFetchDelivery(fetchMock).send('owner/repo#123', 'test message')
    ).rejects.toBeInstanceOf(Error);

    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  test.each([
    ['a 502 with a response', { status: 502, response: { headers: {} } }],
    ['a lost response', { status: 500 }],
  ])('rejects with the original error after %s', async (_name, fields) => {
    const original = Object.assign(new Error('createComment failed'), fields);
    const mockCreateComment = makeCreateCommentMock().mockRejectedValue(original);

    await expect(
      createDelivery(mockCreateComment, () => 1).send('owner/repo#123', 'test message')
    ).rejects.toBe(original);

    expect(mockCreateComment).toHaveBeenCalledTimes(1);
  });

  test('does not retry an error that is not an HTTP failure', async () => {
    const mockCreateComment = makeCreateCommentMock().mockRejectedValue(
      new Error('timeout while 429')
    );

    await expect(
      createDelivery(mockCreateComment, () => 1).send('owner/repo#123', 'test message')
    ).rejects.toThrow('timeout while 429');

    expect(mockCreateComment).toHaveBeenCalledTimes(1);
  });
});

describe('per-user attribution', () => {
  test('the per-user client posts to the configured API root', async () => {
    const ghe = {
      apiBaseUrl: 'https://ghe.example/api/v3',
      graphqlUrl: 'https://ghe.example/api/graphql',
    };
    const createComment = makeCreateCommentMock();
    const fetchSpy = spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ id: 1 }), {
        status: 201,
        headers: { 'content-type': 'application/json' },
      })
    );
    try {
      const delivery = new CommentDelivery({
        appMode: true,
        apiFor: token => githubApi(ghe, token),
        callApi: (_owner, _repo, call) => call({ createComment } as unknown as GitHubApi),
        retryDelayMs: () => 0,
        getUserToken: async () => 'user-token',
      });
      await delivery.asActor('user-1', () => delivery.send('owner/repo#7', 'hello'));

      expect(fetchSpy).toHaveBeenCalledTimes(1);
      const [request] = fetchSpy.mock.calls[0] as [string | URL | Request];
      const url = request instanceof Request ? request.url : String(request);
      expect(url).toBe('https://ghe.example/api/v3/repos/owner/repo/issues/7/comments');
      expect(createComment).not.toHaveBeenCalled();
    } finally {
      fetchSpy.mockRestore();
    }
  });

  // A run detaches from the comment that started it and posts later, after another user's
  // comment was handled on the same thread.
  test("a run's later posts stay authored as the user whose comment started it", async () => {
    const createComment = makeCreateCommentMock();
    const fetchSpy = spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ id: 1 }), {
        status: 201,
        headers: { 'content-type': 'application/json' },
      })
    );
    const tokensFor: string[] = [];
    try {
      const delivery = new CommentDelivery({
        appMode: true,
        apiFor: token => githubApi(GITHUB_COM_HOST, token),
        callApi: (_owner, _repo, call) => call({ createComment } as unknown as GitHubApi),
        retryDelayMs: () => 0,
        getUserToken: async userId => {
          tokensFor.push(userId);
          return `${userId}-token`;
        },
      });
      let release: () => void = () => {};
      const later = new Promise<void>(resolve => {
        release = resolve;
      });
      let detachedRun: Promise<void> = Promise.resolve();
      await delivery.asActor('starter', async () => {
        detachedRun = later.then(() => delivery.send('owner/repo#7', 'result'));
      });
      await delivery.asActor('teammate', () => delivery.send('owner/repo#7', 'reply'));
      release();
      await detachedRun;
      // Outside any comment's handling, a post comes from the installation.
      await delivery.send('owner/repo#7', 'notice');

      expect(tokensFor).toEqual(['teammate', 'starter']);
      expect(createComment).toHaveBeenCalledTimes(1);
    } finally {
      fetchSpy.mockRestore();
    }
  });
});
