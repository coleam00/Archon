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
import { DEFAULT_WEB_AUTH_HEADER } from '../auth/config';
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

function post(path: string, body: unknown, headers: Record<string, string> = {}) {
  return app.request(path, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });
}

async function holds(headers: Record<string, string> = {}): Promise<unknown> {
  const response = await app.request('/api/holds', { headers });
  expect(response.status).toBe(200);
  return response.json();
}

test('each hold route the server registers is the operator table entry', async () => {
  // Only the table's route parses the query with the operation's schema.
  const strict = await app.request('/api/holds?scope=install');
  expect(strict.status).toBe(400);
  expect(await strict.json()).toMatchObject({ refusal: { code: 'input_invalid' } });

  const set = await post('/api/holds/set', { project: PROJECT });
  expect(set.status).toBe(200);
  expect(await set.json()).toMatchObject({ hold: { target: { scope: 'project' } } });
  const allow = await post('/api/holds/allow', { project: PROJECT, item: 'a' });
  expect(allow.status).toBe(200);
  expect(await allow.json()).toMatchObject({ allows: [{ target: { scope: 'item' } }] });
  expect(await holds()).toMatchObject({ holds: [{ target: { scope: 'project' } }] });
  expect((await post('/api/holds/lift', { project: PROJECT })).status).toBe(200);
  expect(await holds()).toEqual({ holds: [], allows: [] });
});

test('a body that is not JSON is refused before a scope is chosen, and writes nothing', async () => {
  const form = (path: string) =>
    app.request(path, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: `project=${PROJECT}`,
    });
  expect((await form('/api/holds/set')).status).toBe(415);
  expect(await holds()).toEqual({ holds: [], allows: [] });

  expect((await post('/api/holds/set', {})).status).toBe(200);
  const installHeld = await holds();
  expect((await form('/api/holds/lift')).status).toBe(415);
  expect(await holds()).toEqual(installHeld);
  expect((await post('/api/holds/lift', {})).status).toBe(200);
});

test('a member reads the holds but may not set, allow or lift one', async () => {
  const member = await findOrCreateUserByPlatformIdentity('web', 'member-1', 'member-1');
  await setUserRole(member.id, 'member');
  const asMember = { [DEFAULT_WEB_AUTH_HEADER]: 'member-1' };
  expect((await post('/api/holds/set', { project: PROJECT })).status).toBe(200);
  const before = await holds();

  for (const [path, body] of [
    ['/api/holds/set', {}],
    ['/api/holds/allow', { project: PROJECT, item: 'a' }],
    ['/api/holds/lift', { project: PROJECT }],
  ] as const) {
    const response = await post(path, body, asMember);
    expect(response.status, path).toBe(403);
    expect(await response.json()).toMatchObject({ refusal: { code: 'not_permitted' } });
  }
  expect(await holds(asMember)).toEqual(before);
  expect((await post('/api/holds/lift', { project: PROJECT })).status).toBe(200);
});
