import { afterAll, beforeAll, expect, test } from 'bun:test';
import { createLogger, setLogSink } from '@archon/paths';
import { githubRefusal, githubSend, GitHubError } from './github-client';

const TOKEN = 'client-test-token-0815';
let answer: () => Response;
let server: ReturnType<typeof Bun.serve>;
beforeAll(() => {
  server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => answer() });
});
afterAll(() => server.stop(true));

async function refusal(status: number, body: string, headers = {}): Promise<GitHubError> {
  answer = () => new Response(body, { status, headers });
  return githubRefusal(await githubSend(fetch, TOKEN, server.url.href));
}

test('a refusal speaks in GitHub’s words, with its reasons and documentation', async () => {
  const error = await refusal(
    422,
    JSON.stringify({
      message: 'Validation Failed',
      errors: [{ resource: 'Issue', code: 'missing' }],
      documentation_url: 'https://docs.test/x',
    })
  );
  expect(error.message).toBe(
    'Validation Failed: {"resource":"Issue","code":"missing"} - https://docs.test/x'
  );
  expect(error.detail).toMatchObject({ kind: 'conflict', status: 422 });
  expect(error.definitiveRefusal).toBe(true);
});

test('a refusal without a JSON reason keeps its status and its rate limit', async () => {
  const error = await refusal(403, '<html>slow down</html>', { 'retry-after': '60' });
  expect(error.message).toBe('GitHub API request failed with HTTP 403');
  expect(error.detail.kind).toBe('rate_limited');
  expect(error.detail.retryAt).toBeDefined();
});

test('a logged refusal keeps its status, and neither it nor a lost call holds the token', async () => {
  const refused = await refusal(404, JSON.stringify({ message: 'Not Found' }));
  const lost = await githubSend(fetch, TOKEN, 'http://127.0.0.1:1/').catch((err: unknown) => err);
  expect(lost).toBeInstanceOf(GitHubError);
  let logged = '';
  const previous = setLogSink(line => {
    logged += line;
  });
  createLogger('test').error({ err: refused }, 'refused');
  setLogSink(previous);
  expect(JSON.parse(logged).err).toMatchObject({ status: 404, message: 'Not Found' });
  for (const error of [refused, lost]) expect(Bun.inspect(error)).not.toContain(TOKEN);
});
