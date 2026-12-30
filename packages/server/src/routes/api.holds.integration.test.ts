// @archon-test-isolated
/**
 * The hold operations as the server registers them (`registerApiRoutes`), against a scratch
 * SQLite home. The conformance suite proves what each operation answers; this proves the
 * production app reaches the table's entries, refuses a body it cannot read as JSON before a
 * scope is chosen, and lets a member read the holds but not write them.
 */
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { mkdtemp, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { OpenAPIHono } from '@hono/zod-openapi';
import { createCodebase } from '@archon/core/db/codebases';
import { closeDatabase, resetDatabase } from '@archon/core/db/connection';
import { findOrCreateUserByPlatformIdentity, setUserRole } from '@archon/core/db/users';
import { ConversationLockManager } from '@archon/core/utils/conversation-lock';
import { removeTempTree } from '@archon/paths/test-utils';
import { asProxyUser } from '../test-support/proxy-identity';
import { WebAdapter } from '../adapters/web';
import { MessagePersistence } from '../adapters/web/persistence';
import { SSETransport } from '../adapters/web/transport';
import { WorkflowEventBridge } from '../adapters/web/workflow-bridge';
import { registerApiRoutes } from './api';
import { validationErrorHook } from './openapi-defaults';

const PROJECT = 'hold-project';
let root = '';
let app: OpenAPIHono;
const saved = { home: process.env.ARCHON_HOME, database: process.env.DATABASE_URL };

beforeAll(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), 'archon-hold-routes-')));
  process.env.ARCHON_HOME = root;
  process.env.DATABASE_URL = '';
  resetDatabase();
  await createCodebase({ name: PROJECT, default_cwd: root });
  const transport = new SSETransport();
  const adapter = new WebAdapter(
    transport,
    new MessagePersistence((id, event) => transport.emit(id, event)),
    new WorkflowEventBridge(transport)
  );
  app = new OpenAPIHono({ defaultHook: validationErrorHook });
  registerApiRoutes(app, adapter, new ConversationLockManager());
});

afterAll(async () => {
  await closeDatabase();
  process.env.ARCHON_HOME = saved.home;
  process.env.DATABASE_URL = saved.database;
  await removeTempTree(root);
});

async function post(path: string, body: unknown, headers: Record<string, string> = {}) {
  return app.request(path, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });
}

async function holds(headers: Record<string, string> = {}): Promise<unknown> {
  const response = await app.request('/api/hold/list', { headers });
  expect(response.status).toBe(200);
  return response.json();
}

test('each hold route the server registers is the operator table entry', async () => {
  // Only the table's route parses the query with the operation's schema.
  const strict = await app.request('/api/hold/list?scope=install');
  expect(strict.status).toBe(400);
  expect(await strict.json()).toMatchObject({ refusal: { code: 'input_invalid' } });
  // The route is named by its resource and action; 0.19's `GET /api/holds` is gone, not aliased.
  expect((await app.request('/api/holds')).status).toBe(404);
  // Taking back a record is `withdraw` on every operation; the old spellings are not aliased.
  for (const old of ['/api/hold/lift', '/api/link/end', '/api/item/priority-clear'])
    expect((await post(old, {})).status).toBe(404);

  const set = await post('/api/hold/set', { project: PROJECT });
  expect(set.status).toBe(200);
  expect(await set.json()).toMatchObject({ hold: { target: { scope: 'project' } } });
  const allow = await post('/api/hold/allow', { project: PROJECT, item: 'a' });
  expect(allow.status).toBe(200);
  expect(await allow.json()).toMatchObject({ allows: [{ target: { scope: 'item' } }] });
  expect(await holds()).toMatchObject({ holds: [{ target: { scope: 'project' } }] });
  expect((await post('/api/hold/withdraw', { project: PROJECT })).status).toBe(200);
  expect(await holds()).toEqual({ holds: [], allows: [] });
});

test('a body that is not JSON is refused before a scope is chosen, and writes nothing', async () => {
  const form = (path: string) =>
    app.request(path, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: `project=${PROJECT}`,
    });
  expect((await form('/api/hold/set')).status).toBe(415);
  expect(await holds()).toEqual({ holds: [], allows: [] });

  expect((await post('/api/hold/set', { install: true })).status).toBe(200);
  const installHeld = await holds();
  expect((await form('/api/hold/withdraw')).status).toBe(415);
  expect(await holds()).toEqual(installHeld);
  expect((await post('/api/hold/withdraw', { install: true })).status).toBe(200);
});

test('a JSON body is read as JSON whatever its content type spells, and its scope holds', async () => {
  expect((await post('/api/hold/set', { install: true })).status).toBe(200);
  const install = await holds();
  const as = (contentType: string, path: string) =>
    app.request(path, {
      method: 'POST',
      headers: { 'content-type': contentType },
      body: JSON.stringify({ project: PROJECT }),
    });

  const set = await as('application/json; charset="utf-8;x"', '/api/hold/set');
  expect(set.status).toBe(200);
  expect(await set.json()).toMatchObject({ hold: { target: { scope: 'project' } } });
  const withdrawn = await as('Application/JSON', '/api/hold/withdraw');
  expect(withdrawn.status).toBe(200);
  expect(await withdrawn.json()).toMatchObject({ hold: { target: { scope: 'project' } } });
  // The install hold was neither written over nor withdrawn.
  expect(await holds()).toEqual(install);
  expect((await post('/api/hold/withdraw', { install: true })).status).toBe(200);
});

test('a member reads the holds but may not set, allow or withdraw one', async () => {
  const member = await findOrCreateUserByPlatformIdentity('web', 'member-1', 'member-1');
  await setUserRole(member.id, 'member');
  expect((await post('/api/hold/set', { project: PROJECT })).status).toBe(200);
  const before = await holds();

  for (const [path, body] of [
    ['/api/hold/set', { install: true }],
    ['/api/hold/allow', { project: PROJECT, item: 'a' }],
    ['/api/hold/withdraw', { project: PROJECT }],
  ] as const) {
    const response = await asProxyUser('member-1', identity => post(path, body, identity));
    expect(response.status, path).toBe(403);
    expect(await response.json()).toMatchObject({ refusal: { code: 'not_permitted' } });
  }
  expect(await asProxyUser('member-1', holds)).toEqual(before);
  expect((await post('/api/hold/withdraw', { project: PROJECT })).status).toBe(200);
});

test('an admin sets and allows a hold, and withdraws one the operator set', async () => {
  const admin = await findOrCreateUserByPlatformIdentity('web', 'admin-1', 'admin-1');
  await setUserRole(admin.id, 'admin');
  const postAsAdmin = (path: string, body: unknown) =>
    asProxyUser('admin-1', identity => post(path, body, identity));

  expect((await postAsAdmin('/api/hold/set', { install: true })).status).toBe(200);
  expect(await holds()).toMatchObject({ holds: [{ id: 'install', setBy: admin.id }] });
  expect((await postAsAdmin('/api/hold/allow', { project: PROJECT })).status).toBe(200);
  expect(await holds()).toMatchObject({
    allows: [{ target: { scope: 'project' }, setBy: admin.id, excepts: { id: 'install' } }],
  });
  expect((await post('/api/hold/withdraw', { install: true })).status).toBe(200);

  // A hold has no starter: an admin withdraws the operator's as their own.
  expect((await post('/api/hold/set', { project: PROJECT })).status).toBe(200);
  expect(await holds()).toMatchObject({ holds: [{ target: { scope: 'project' }, setBy: 'api' }] });
  expect((await postAsAdmin('/api/hold/withdraw', { project: PROJECT })).status).toBe(200);
  expect(await holds()).toEqual({ holds: [], allows: [] });
});
