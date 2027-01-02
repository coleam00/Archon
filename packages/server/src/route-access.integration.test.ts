// @archon-test-isolated
/**
 * Who may use the writing routes outside the operator table, on the app the server registers
 * (`registerServerRoutes`) over a scratch SQLite home. The inventory reads the routes from that
 * app, so a new one fails until its definition says who may use it (`routes/route-access.ts`).
 */
import { afterAll, beforeAll, beforeEach, expect, test } from 'bun:test';
import { mkdtemp, readFile, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { OpenAPIHono } from '@hono/zod-openapi';
import type { GitHubAdapter } from '@archon/adapters';
import { createCodebase } from '@archon/core/db/codebases';
import { closeDatabase, resetDatabase } from '@archon/core/db/connection';
import { getCodebaseEnvVars, setCodebaseEnvVar } from '@archon/core/db/env-vars';
import { findOrCreateUserByPlatformIdentity, setUserRole } from '@archon/core/db/users';
import { operatorDeclarations } from '@archon/core/operations/operator-declarations';
import { setPlatformPolicies } from '@archon/core/platforms/registry';
import { ConversationLockManager } from '@archon/core/utils/conversation-lock';
import { removeTempTree } from '@archon/paths/test-utils';
import { registerBuiltinProviders } from '@archon/providers/in-process';
import { WebAdapter } from './adapters/web';
import { MessagePersistence } from './adapters/web/persistence';
import { SSETransport } from './adapters/web/transport';
import { WorkflowEventBridge } from './adapters/web/workflow-bridge';
import { validationErrorHook } from './routes/openapi-defaults';
import { type RouteAccess, WHO_MAY_USE } from './routes/route-access';
import { registerServerRoutes } from './server-routes';
import type { AttentionRouter } from './services/attention-router';
import { serverOperatorDeps } from './services/operator-deps';
import { WebPushDestination } from './services/web-push';

const HEADER = 'X-Test-User';
const saved = {
  ARCHON_HOME: process.env.ARCHON_HOME,
  DATABASE_URL: process.env.DATABASE_URL,
  WEB_UI_DEV: process.env.WEB_UI_DEV,
  ARCHON_WEB_AUTH_HEADER: process.env.ARCHON_WEB_AUTH_HEADER,
};
let root = '';
let project = '';
let app: OpenAPIHono;

/** Whether distinct users reach the install; without them a request acts as the operator. */
function webLogin(on: boolean): void {
  if (on) process.env.ARCHON_WEB_AUTH_HEADER = HEADER;
  else delete process.env.ARCHON_WEB_AUTH_HEADER;
}

beforeAll(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), 'archon-route-access-')));
  process.env.ARCHON_HOME = root;
  process.env.DATABASE_URL = '';
  process.env.WEB_UI_DEV = '1'; // no static files
  resetDatabase();
  registerBuiltinProviders();
  setPlatformPolicies([]);
  project = (await createCodebase({ name: 'route-access', default_cwd: root })).id;
  for (const role of ['member', 'admin'] as const) {
    const user = await findOrCreateUserByPlatformIdentity('web', role, role);
    await setUserRole(user.id, role);
  }

  const transport = new SSETransport();
  const webAdapter = new WebAdapter(
    transport,
    new MessagePersistence((id, event) => transport.emit(id, event)),
    new WorkflowEventBridge(transport)
  );
  const drainQueuedStarts = async () => ({
    hostIds: [],
    refusedStarts: [],
    retryingStarts: [],
    failures: [],
  });
  app = new OpenAPIHono({ defaultHook: validationErrorHook });
  registerServerRoutes(app, {
    webAdapter,
    lockManager: new ConversationLockManager(),
    activePlatforms: [],
    attention: {
      webPush: new WebPushDestination(),
      router: { health: () => [] } as unknown as AttentionRouter,
      tracker: undefined,
    },
    // Configured, so that its webhook route is registered; no test delivers to it.
    adapters: { github: {} as GitHubAdapter },
    githubAppAuthProvider: null,
    webhookSources: { hasSource: () => false, receive: async () => 'unauthenticated' },
    drainQueuedStarts,
    operatorDeps: serverOperatorDeps({
      platforms: new Map([['web', webAdapter]]),
      webAdapter,
      drainQueuedStarts,
      triggerHostId: 'test-host',
      drainedHostIds: ['test-host'],
      wakes: false,
      appVersion: 'test',
    }),
    webDistPath: undefined,
    commit: undefined,
  });
});

beforeEach(() => {
  webLogin(true);
});

afterAll(async () => {
  await closeDatabase();
  for (const [name, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  await removeTempTree(root);
});

const routeKey = (method: string, path: string): string =>
  `${method.toUpperCase()} ${path.replace(/\{(\w+)\}/g, ':$1')}`;

/** What each route definition says about who may use it, by route. */
function statedAccess(): Map<string, unknown> {
  const stated = new Map<string, unknown>();
  for (const definition of app.openAPIRegistry.definitions) {
    if (definition.type !== 'route') continue;
    const { method, path, [WHO_MAY_USE]: access } = definition.route;
    stated.set(routeKey(method, path), access);
  }
  return stated;
}

function send(method: string, path: string, who?: string, body?: unknown): Promise<Response> {
  const headers = { 'content-type': 'application/json', ...(who && { [HEADER]: who }) };
  return Promise.resolve(app.request(path, { method, headers, body: JSON.stringify(body) }));
}

// Better Auth's own `/api/auth/*` handler is mounted only while web login is configured, and
// `/mcp` serves the operator table, so neither is here.
const WRITING_ROUTES: Record<string, RouteAccess> = {
  'PUT /api/auth/providers/:provider/:name': 'admin',
  'DELETE /api/auth/providers/:provider/:name': 'admin',
  'POST /api/auth/providers/:provider/oauth/start': 'admin',
  'POST /api/auth/providers/:provider/oauth/poll': 'admin',
  'PUT /api/codebases/:id/env': 'admin',
  'DELETE /api/codebases/:id/env/:key': 'admin',
  'POST /api/plugins': 'admin',
  'PATCH /api/config/assistants': 'admin',
  'PATCH /api/config/tiers': 'admin',
  'PATCH /api/config/aliases': 'admin',
  'PATCH /api/auth/me/ai-prefs/tiers': 'self',
  'PATCH /api/auth/me/ai-prefs/aliases': 'self',
  'PATCH /api/auth/me/ai-prefs/default': 'self',
  'POST /api/auth/github/device/start': 'self',
  'POST /api/auth/github/device/poll': 'self',
  'DELETE /api/auth/github': 'self',
  'POST /api/web-push/subscriptions': 'self',
  'DELETE /api/web-push/subscriptions': 'self',
  'POST /api/conversations': 'identified',
  'PATCH /api/conversations/:id': 'conversationAccess',
  'DELETE /api/conversations/:id': 'conversationAccess',
  'POST /api/conversations/:id/message': 'conversationAccess',
  'POST /api/conversations/:id/cancel': 'conversationAccess',
  'POST /api/codebases/base-branch': 'anyone',
  'POST /api/providers/:id/credential-check': 'anyone',
};

/** Routes with no OpenAPI definition to say it on. */
const RAW_ROUTES: Record<string, string> = {
  'POST /webhooks/github': 'whoever signs the delivery',
  'POST /webhooks/sources/:sourceInstanceId': 'whoever signs the delivery',
  'POST /api/auth/oauth2/register': 'nobody: a 404 while OAuth sign-in is off',
};

test('every writing route outside the operator table says who may use it', () => {
  const table = new Set(
    Object.values(operatorDeclarations).map(({ http }) => routeKey(http.method, http.path))
  );
  const stated = statedAccess();
  const found: Record<string, unknown> = {};
  for (const { method, path } of app.routes) {
    const key = routeKey(method, path);
    if (method === 'GET' || table.has(key) || key in RAW_ROUTES) continue;
    if (method === 'ALL' && (path.endsWith('/*') || path === '/mcp')) continue;
    // `toEqual` skips an undefined value, so a route that says nothing needs one.
    found[key] = stated.get(key) ?? 'says nothing';
  }
  expect(found).toEqual(WRITING_ROUTES);
});

test('every admin route refuses a member and a caller nobody identified', async () => {
  const admin = [...statedAccess()].filter(([, access]) => access === 'admin');
  expect(admin.length).toBeGreaterThan(0);
  for (const [key] of admin) {
    const [method = '', path = ''] = key.split(' ');
    expect((await send(method, path, 'member')).status, key).toBe(403);
    expect((await send(method, path)).status, key).toBe(401);
  }
});

/** One valid request per route this rule was missing on, each writing `value`. */
const changes = (value: string): [method: string, path: string, body?: unknown][] => [
  ['PUT', `/api/codebases/${project}/env`, { key: 'ADDED', value }],
  ['DELETE', `/api/codebases/${project}/env/SEEDED`],
  ['PATCH', '/api/config/assistants', { assistants: { claude: { model: value } } }],
  ['PATCH', '/api/config/tiers', { tiers: { large: { provider: 'claude', model: value } } }],
  ['PATCH', '/api/config/aliases', { aliases: { '@x': { provider: 'claude', model: value } } }],
];
const readConfig = (): Promise<string> => readFile(join(root, 'config.yaml'), 'utf8');

test.each([
  ['an admin', true, 'admin'],
  ['the operator of an install without login', false, undefined],
] as const)(
  '%s changes project variables and model settings, a member none of them',
  async (_name, login, who) => {
    const value = `by-${who ?? 'operator'}`;
    webLogin(login);
    await setCodebaseEnvVar(project, 'SEEDED', 'secret');
    for (const [method, path, body] of changes(value)) {
      expect((await send(method, path, who, body)).status, `${method} ${path}`).toBe(200);
    }
    expect(await getCodebaseEnvVars(project)).toEqual({ ADDED: value });
    const config = await readConfig();
    expect(config.split(value)).toHaveLength(4); // the assistant, the tier and the alias

    webLogin(true);
    await setCodebaseEnvVar(project, 'SEEDED', 'secret');
    for (const [method, path, body] of changes('by-member')) {
      expect((await send(method, path, 'member', body)).status, `${method} ${path}`).toBe(403);
    }
    expect(await getCodebaseEnvVars(project)).toEqual({ ADDED: value, SEEDED: 'secret' });
    expect(await readConfig()).toBe(config);

    // Reading the names is everyone's; the values are nobody's.
    const names = await send('GET', `/api/codebases/${project}/env`, 'member');
    expect(await names.json()).toEqual({ keys: ['ADDED', 'SEEDED'] });
  }
);
