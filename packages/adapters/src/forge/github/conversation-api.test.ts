import { afterAll, beforeAll, beforeEach, expect, test } from 'bun:test';
import { githubApi } from './conversation-api';

const requests: { line: string; authorization: string | null; body: string }[] = [];
let server: ReturnType<typeof Bun.serve>;
let answer: () => Response;
beforeAll(() => {
  server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(request) {
      const { pathname, search } = new URL(request.url);
      requests.push({
        line: `${request.method} ${pathname}${search}`,
        authorization: request.headers.get('authorization'),
        body: await request.text(),
      });
      return answer();
    },
  });
});
afterAll(() => server.stop(true));
beforeEach(() => {
  requests.length = 0;
});
const api = () => githubApi(`${server.url.origin}/api/v3`, 'the-token');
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

test('reads a thread’s comments and a repository’s default branch', async () => {
  const comments = [
    { body: 'hi', user: { login: 'someone' } },
    { body: null, user: null },
  ];
  answer = () => Response.json(comments);
  expect(await api().listComments(issue)).toEqual(comments);
  answer = () => Response.json({ default_branch: 'trunk', private: true });
  expect(await api().defaultBranch(issue)).toBe('trunk');
  expect(requests.map(({ line }) => line)).toEqual([
    'GET /api/v3/repos/acme/widgets/issues/7/comments?per_page=20&sort=created&direction=desc',
    'GET /api/v3/repos/acme/widgets',
  ]);
});
