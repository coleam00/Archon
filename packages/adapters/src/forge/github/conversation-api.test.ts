import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { githubApi } from './conversation-api';

const requests: { line: string; authorization: string | null; body: string }[] = [];
let server: ReturnType<typeof Bun.serve>;
let answer: (request: { url: URL; body: string }) => Response;
beforeAll(() => {
  server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(request) {
      const url = new URL(request.url);
      const body = await request.text();
      requests.push({
        line: `${request.method} ${url.pathname}${url.search}`,
        authorization: request.headers.get('authorization'),
        body,
      });
      return answer({ url, body });
    },
  });
});
afterAll(() => server.stop(true));
beforeEach(() => {
  requests.length = 0;
});
const api = () => {
  const { origin } = server.url;
  return githubApi(
    { apiBaseUrl: `${origin}/api/v3`, graphqlUrl: `${origin}/api/graphql` },
    'the-token'
  );
};
const issue = { owner: 'acme', repo: 'widgets', issue_number: 7 };

test('posts a comment once with the given token, whatever the stored answer says', async () => {
  answer = () => new Response('not json', { status: 201 });
  await api().createComment({ ...issue, body: 'hello' });
  expect(requests).toEqual([
    {
      line: 'POST /api/v3/repos/acme/widgets/issues/7/comments',
      authorization: 'Bearer the-token',
      body: '{"body":"hello"}',
    },
  ]);
});

test('reads the default branch of a repository', async () => {
  answer = () => Response.json({ default_branch: 'trunk', private: true });
  expect(await api().defaultBranch(issue)).toBe('trunk');
  expect(requests.map(({ line }) => line)).toEqual(['GET /api/v3/repos/acme/widgets']);
});

describe('listComments', () => {
  interface Stored {
    body: string;
    author: { __typename: string; login: string } | null;
  }
  const written = (count: number): Stored[] =>
    Array.from({ length: count }, (_, index) => ({
      body: `comment ${String(index + 1)}`,
      author: { __typename: 'User', login: 'someone' },
    }));

  /** A thread as GitHub serves it: REST pages from the oldest whatever sort is asked for. */
  function serveThread(thread: Stored[]): void {
    answer = ({ url, body }) => {
      if (url.pathname === '/api/graphql') {
        const { query, variables } = JSON.parse(body) as { query: string; variables: unknown };
        expect(variables).toEqual({ owner: 'acme', repo: 'widgets', number: 7 });
        const last = Number(/comments\(last:(\d+)\)/.exec(query)?.[1]);
        const issueOrPullRequest = { comments: { nodes: thread.slice(-last) } };
        return Response.json({ data: { repository: { issueOrPullRequest } } });
      }
      const size = Number(url.searchParams.get('per_page') ?? 30);
      const start = (Number(url.searchParams.get('page') ?? 1) - 1) * size;
      return Response.json(
        thread
          .slice(start, start + size)
          .map(({ body: text, author }) => ({ body: text, user: author }))
      );
    };
  }

  test.each([
    { count: 3, first: 1 },
    { count: 56, first: 37 },
  ])('of $count comments reads the newest 20 in written order, in one request', async thread => {
    serveThread(written(thread.count));
    const comments = await api().listComments(issue);
    expect(comments.map(({ body }) => body)).toEqual(
      written(thread.count)
        .slice(thread.first - 1)
        .map(({ body }) => body)
    );
    expect(requests).toHaveLength(1);
    expect(requests[0].authorization).toBe('Bearer the-token');
  });

  test('names a bot as GitHub shows it, and gives null for no author', async () => {
    serveThread([
      { body: 'review', author: { __typename: 'Bot', login: 'helper' } },
      { body: 'thanks', author: { __typename: 'User', login: 'someone' } },
      { body: 'old', author: null },
    ]);
    expect((await api().listComments(issue)).map(({ author }) => author)).toEqual([
      'helper[bot]',
      'someone',
      null,
    ]);
  });

  test('throws when GitHub refuses the query in an answer with status 200', async () => {
    const message = 'Could not resolve to an issue or pull request with the number of 7.';
    answer = () =>
      Response.json({
        data: { repository: { issueOrPullRequest: null } },
        errors: [{ type: 'NOT_FOUND', path: ['repository', 'issueOrPullRequest'], message }],
      });
    await expect(api().listComments(issue)).rejects.toMatchObject({
      detail: { kind: 'not_found' },
    });
  });

  // `withApiToken` renews an App's token on exactly this.
  test('a token GitHub no longer accepts throws with status 401', async () => {
    answer = () => Response.json({ message: 'Bad credentials' }, { status: 401 });
    await expect(api().listComments(issue)).rejects.toMatchObject({ status: 401 });
  });
});
