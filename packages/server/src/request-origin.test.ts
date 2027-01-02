// @archon-test-isolated
import { afterEach, expect, mock, test } from 'bun:test';
import { OpenAPIHono } from '@hono/zod-openapi';

const OPERATOR_TOKEN = 'archon_op_live';
const realTokens = await import('@archon/core/db/operator-tokens');
mock.module('@archon/core/db/operator-tokens', () => ({
  ...realTokens,
  operatorTokenName: async (hash: string) =>
    hash === realTokens.operatorTokenHash(OPERATOR_TOKEN) ? 'factory' : null,
}));
const { guardRequestOrigin } = await import('./request-origin');

let handled = 0;
afterEach(() => {
  handled = 0;
});

function serve(env: NodeJS.ProcessEnv = {}) {
  const app = new OpenAPIHono();
  guardRequestOrigin(app, env);
  app.all('*', c => {
    handled += 1;
    return c.text('handled');
  });
  return app;
}

type Headers = Record<string, string>;
const ask = (headers: Headers, { method = 'GET', path = '/api/runs', env = {} } = {}) =>
  serve(env).request(path, { method, headers });

const EVIL = 'https://evil.example';
const LOCAL = 'localhost:3090';
const REBOUND = 'evil.example:3090';

test.each<[string, string, Headers]>([
  ['a read', 'GET', { host: LOCAL, origin: EVIL, 'sec-fetch-site': 'cross-site' }],
  ['a preflight', 'OPTIONS', { host: LOCAL, origin: EVIL, 'sec-fetch-site': 'cross-site' }],
  [
    'a form post that navigates',
    'POST',
    {
      host: LOCAL,
      origin: EVIL,
      'sec-fetch-site': 'cross-site',
      'sec-fetch-mode': 'navigate',
      'content-type': 'application/x-www-form-urlencoded',
    },
  ],
  ['a post without a body', 'POST', { host: LOCAL, origin: EVIL }],
  ['a JSON post to a LAN address', 'POST', { host: '192.168.1.10:3090', origin: EVIL }],
  ['a sandboxed frame', 'POST', { host: LOCAL, origin: 'null' }],
  ['a local page on another port', 'POST', { host: LOCAL, origin: 'http://localhost:5555' }],
  ['a same-site page', 'GET', { host: LOCAL, 'sec-fetch-site': 'same-site' }],
  ['a rebound read', 'GET', { host: REBOUND }],
  ['a rebound write', 'POST', { host: REBOUND, origin: `http://${REBOUND}` }],
  ['a rebound name with a trailing dot', 'GET', { host: 'evil.example.:3090' }],
  ['a name that starts like an address', 'GET', { host: '127.0.0.1.evil.example:3090' }],
])('%s from another website is refused before any route', async (_case, method, headers) => {
  const response = await ask(headers, { method });
  expect(response.status).toBe(403);
  expect(((await response.json()) as { error: string }).error).toContain('WEB_UI_ORIGIN');
  expect(response.headers.get('access-control-allow-origin')).toBeNull();
  expect(handled).toBe(0);
});

test.each([
  'localhost:3090',
  '127.0.0.1:3090',
  '[::1]:3090',
  '192.168.1.10:3090',
  '100.66.105.26:3090',
  'nas:3090',
  'studio.local:3090',
  'studio.tail1234.ts.net:3090',
])('over plain http, %s serves its own console and clients without an Origin', async host => {
  for (const [method, headers] of [
    ['GET', {}],
    ['POST', {}],
    ['POST', { origin: `http://${host}` }],
  ] as const)
    expect((await ask({ host, ...headers }, { method })).status).toBe(200);
});

test('behind an https proxy the console works under any name, and when the proxy rewrites Host', async () => {
  for (const host of ['archon.example.com', '127.0.0.1:3090']) {
    const own = { host, 'sec-fetch-site': 'same-origin' };
    expect((await ask(own)).status).toBe(200);
    const write = { ...own, origin: 'https://archon.example.com' };
    expect((await ask(write, { method: 'POST' })).status).toBe(200);
  }
});

test('a link from another site opens the console', async () => {
  const link = { host: LOCAL, 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'navigate' };
  expect((await ask(link, { path: '/console' })).status).toBe(200);
});

test('ARCHON_PUBLIC_URL makes its host known to every client', async () => {
  const headers = { host: 'archon.example.com' };
  expect((await ask(headers)).status).toBe(403);
  const env = { ARCHON_PUBLIC_URL: 'https://archon.example.com/tools' };
  expect((await ask(headers, { env })).status).toBe(200);
});

test('WEB_UI_ORIGIN allows the origins it names, with CORS, and nothing else', async () => {
  const env = { WEB_UI_ORIGIN: 'https://ui.example.com/, http://ui.test:8080' };
  for (const origin of ['https://ui.example.com', 'http://ui.test:8080']) {
    const page = { host: LOCAL, origin, 'sec-fetch-site': 'cross-site' };
    const preflight = await ask(page, { method: 'OPTIONS', env });
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get('access-control-allow-origin')).toBe(origin);
    expect((await ask(page, { method: 'POST', env })).status).toBe(200);
  }
  expect((await ask({ host: LOCAL, origin: EVIL }, { env })).status).toBe(403);
  const wildcard = { WEB_UI_ORIGIN: '*' };
  expect((await ask({ host: LOCAL, origin: EVIL }, { env: wildcard })).status).toBe(403);
});

test('only a live operator token passes under an unknown name', async () => {
  const withToken = (token: string) => ({ host: REBOUND, authorization: `Bearer ${token}` });
  expect((await ask(withToken(OPERATOR_TOKEN))).status).toBe(200);
  expect((await ask(withToken('archon_op_guess'))).status).toBe(403);
  // Read as no credential on /api, so it must not open the way to the anonymous operator.
  expect((await ask(withToken('archon_at_guess'))).status).toBe(403);
});

test.each([
  ['POST', '/mcp'],
  ['GET', '/.well-known/oauth-protected-resource/mcp'],
  ['POST', '/api/auth/oauth2/token'],
  ['POST', '/webhooks/github'],
])('%s %s checks its own credential, so any origin and name reaches it', async (method, path) => {
  const headers = { host: REBOUND, origin: EVIL, 'sec-fetch-site': 'cross-site' };
  expect((await ask(headers, { method, path })).status).toBe(200);
});
