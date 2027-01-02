// @archon-test-postgres
import { Pool } from 'pg';
import { afterEach, beforeEach, expect, mock, spyOn, test } from 'bun:test';
import { useProxyHeader } from '../test-support/proxy-identity';
import { mkdtempSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sendNotification, WebPushError } from 'web-push';
import { OpenAPIHono } from '@hono/zod-openapi';
import { closeDatabase, getDatabase, resetDatabase } from '@archon/core/db/connection';
import { listNotifiedTerminalRuns } from '@archon/core/db/push-notice-runs';
import { createWorkflowRun } from '@archon/core/db/workflows';
import { createWorkflowStore } from '@archon/core/workflows/store-adapter';
import {
  getDagResumeSnapshot,
  insertWorkflowEvent,
  listAttentionNotices,
} from '@archon/core/db/workflow-events';
import { webPushPayloadSchema } from '@archon/core/schemas/web-push';
import { listWebPushSubscriptions } from '@archon/core/db/web-push-subscriptions';
import { startRunLiveOwner, type RunLiveOwner } from '@archon/core/services/run-live-owner';
import { currentExecutionOwner } from '@archon/workflows/store';
import { EXECUTION_OWNER_METADATA_KEY } from '@archon/workflows/schemas/run-metadata';
import type { ToolCallAttention } from '@archon/workflows/schemas/run-attention';
import { removeTempTree } from '@archon/paths/test-utils';
import { ConversationLockManager } from '@archon/core/utils/conversation-lock';
import { registerApiRoutes } from '../routes/api';
import { validationErrorHook } from '../routes/openapi-defaults';
import { WebAdapter } from '../adapters/web';
import { SSETransport } from '../adapters/web/transport';
import { MessagePersistence } from '../adapters/web/persistence';
import { WorkflowEventBridge } from '../adapters/web/workflow-bridge';
import { AttentionRouter, type PushDestination } from './attention-router';
import { loadVapidKeys, subscribeWebPush, WebPushDestination } from './web-push';

let root: string;
let savedHome: string | undefined;
let savedDatabase: string | undefined;
let userId: string;
const postgresUrl = process.env.ARCHON_TEST_PG_URL;
let postgresAdmin: Pool | undefined;
let scratchDatabase: string | undefined;
let savedAuthSecret: string | undefined;
const owners: RunLiveOwner[] = [];
const subscription = (name: string) => ({
  endpoint: `https://push.example/${name}`,
  keys: { p256dh: 'B'.repeat(87), auth: 'A'.repeat(22) },
});
const sent = { statusCode: 201, headers: {}, body: '' };
useProxyHeader();

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'archon-push-test-'));
  savedHome = process.env.ARCHON_HOME;
  savedDatabase = process.env.DATABASE_URL;
  process.env.ARCHON_HOME = root;
  process.env.DATABASE_URL = '';
  savedAuthSecret = process.env.BETTER_AUTH_SECRET;
  process.env.BETTER_AUTH_SECRET = '';
  if (postgresUrl) {
    postgresAdmin = new Pool({ connectionString: postgresUrl });
    scratchDatabase = `archon_attention_${crypto.randomUUID().replaceAll('-', '')}`;
    await postgresAdmin.query(`CREATE DATABASE "${scratchDatabase}"`);
    const url = new URL(postgresUrl);
    url.pathname = `/${scratchDatabase}`;
    process.env.DATABASE_URL = url.toString();
  }
  resetDatabase();
  userId = crypto.randomUUID();
  await getDatabase().query('INSERT INTO remote_agent_users (id) VALUES ($1)', [userId]);
});
afterEach(async () => {
  await Promise.all(owners.splice(0).map(owner => owner.close()));
  await closeDatabase();
  if (postgresAdmin && scratchDatabase) {
    try {
      await postgresAdmin.query(`DROP DATABASE "${scratchDatabase}" WITH (FORCE)`);
    } finally {
      await postgresAdmin.end();
      postgresAdmin = undefined;
      scratchDatabase = undefined;
    }
  }
  if (savedAuthSecret === undefined) delete process.env.BETTER_AUTH_SECRET;
  else process.env.BETTER_AUTH_SECRET = savedAuthSecret;
  if (savedHome === undefined) delete process.env.ARCHON_HOME;
  else process.env.ARCHON_HOME = savedHome;
  if (savedDatabase === undefined) delete process.env.DATABASE_URL;
  else process.env.DATABASE_URL = savedDatabase;
  await removeTempTree(root);
});
/** A paused run's metadata at an attention wait at node 'review'. */
const reviewWait = (pauseId: string, message: string) => ({
  wait: {
    kind: 'attention',
    owner: 'node',
    nodeId: 'review',
    waitingSince: '2026-10-13T01:00:00.000Z',
    message,
    pauseId,
  },
});
async function pause(pauseId = 'first', metadata?: Record<string, unknown>): Promise<string> {
  const run = await createWorkflowRun({
    workflow_name: 'nightly',
    user_message: 'private input',
    origin: { userId },
  });
  await getDatabase().query(
    "UPDATE remote_agent_workflow_runs SET status = 'paused', metadata = $1 WHERE id = $2",
    [JSON.stringify(metadata ?? reviewWait(pauseId, 'private question')), run.id]
  );
  return run.id;
}

const openCall = (call: Partial<ToolCallAttention> = {}): ToolCallAttention => ({
  streamId: 'stream',
  nodeId: 'inspect',
  provider: 'codex',
  toolCallId: 'one',
  name: 'shell',
  title: 'private command line',
  startedAt: '2026-12-07T02:30:00.000Z',
  lastProgressAt: '2026-12-07T02:36:00.000Z',
  raisedAt: '2026-12-07T03:06:00.000Z',
  thresholdMs: 1_800_000,
  ...call,
});
const laterCall = openCall({
  toolCallId: 'two',
  name: 'web_fetch',
  raisedAt: '2026-12-07T03:20:00.000Z',
});
async function setCalls(
  runId: string,
  calls: ToolCallAttention[],
  owner: object = { [EXECUTION_OWNER_METADATA_KEY]: currentExecutionOwner() }
): Promise<void> {
  await getDatabase().query(
    "UPDATE remote_agent_workflow_runs SET status = 'running', metadata = $1 WHERE id = $2",
    [
      JSON.stringify({
        tool_call_attention: calls,
        ...owner,
      }),
      runId,
    ]
  );
}
async function stall(calls: ToolCallAttention[] = [openCall()]): Promise<string> {
  const runId = await pause();
  await setCalls(runId, calls);
  owners.push(await startRunLiveOwner(runId));
  return runId;
}
async function finish(runId: string): Promise<void> {
  await getDatabase().query(
    "UPDATE remote_agent_workflow_runs SET status = 'completed', metadata = '{}' WHERE id = $1",
    [runId]
  );
}
const payloads = (sender: { mock: { calls: unknown[][] } }): unknown[] =>
  sender.mock.calls.map(call => JSON.parse(String(call[1])));

test('activation is quiet; new occurrences and terminal follow-ups survive repeated scans and restart', async () => {
  const sender = mock<typeof sendNotification>(async () => sent);
  const destination = new WebPushDestination(new Set(), sender);
  const stale = await pause();
  await subscribeWebPush(destination, userId, subscription('one'));
  const router = new AttentionRouter([destination], new Set());
  await router.scan();
  expect(sender).not.toHaveBeenCalled();
  expect((await listAttentionNotices([stale]))[0]?.data).toEqual({
    destination: 'web-push',
    key: 'review:first',
    baseline: true,
  });
  const current = await pause('first', {
    wait: {
      ...reviewWait('first', 'private declared decision').wait,
      form: 'select',
      options: [
        { id: 'ship', label: 'Ship' },
        { id: 'rework', label: 'Rework' },
      ],
    },
  });
  await Promise.all([router.scan(), router.scan()]);
  await new AttentionRouter([destination], new Set()).scan();
  expect(sender).toHaveBeenCalledTimes(1);
  expect(sender.mock.calls[0]?.[0]).toEqual(subscription('one'));
  expect(sender.mock.calls[0]?.[2]).toEqual({
    vapidDetails: { subject: 'https://archon.diy', ...loadVapidKeys() },
    timeout: 10_000,
  });
  expect(JSON.parse(String(sender.mock.calls[0]?.[1]))).toEqual({
    runId: current,
    workflowName: 'nightly',
    kind: 'attention',
  });
  await getDatabase().query('UPDATE remote_agent_workflow_runs SET metadata = $1 WHERE id = $2', [
    JSON.stringify(reviewWait('second', 'private second question')),
    current,
  ]);
  await router.scan();
  expect(sender).toHaveBeenCalledTimes(2);
  await getDatabase().query(
    "UPDATE remote_agent_workflow_runs SET status = 'completed' WHERE id IN ($1, $2)",
    [current, stale]
  );
  await router.scan();
  await router.scan();
  expect(sender).toHaveBeenCalledTimes(3);
  expect(JSON.parse(String(sender.mock.calls[2]?.[1]))).toEqual({
    runId: current,
    workflowName: 'nightly',
    kind: 'terminal',
  });
  expect((await listAttentionNotices([stale])).length).toBe(1);
  const snapshot = await getDagResumeSnapshot(current);
  expect(snapshot.completedNodeOutputs.size).toBe(0);
  expect(snapshot.failedNodes.size).toBe(0);
  expect(snapshot.costUsd).toBeUndefined();
});

test('empty activation survives restart and failure retries all browsers without a premature ledger row', async () => {
  let fail = true;
  const sender = mock<typeof sendNotification>(async sub => {
    expect(await listAttentionNotices([runId])).toEqual([]);
    if (fail && sub.endpoint.endsWith('/two'))
      throw new WebPushError(
        'private endpoint in vendor message',
        503,
        {},
        'private body',
        sub.endpoint
      );
    return sent;
  });
  const destination = new WebPushDestination(new Set(), sender);
  await subscribeWebPush(destination, userId, subscription('one'));
  await subscribeWebPush(destination, userId, subscription('two'));
  const runId = await pause();
  const output = spyOn(process.stdout, 'write').mockImplementation(() => true);
  let lines: string[];
  try {
    await new AttentionRouter([destination], new Set()).scan();
    lines = output.mock.calls.map(call => String(call[0]));
  } finally {
    output.mockRestore();
  }
  expect(lines.join('')).not.toContain('https://push.example');
  expect(lines.join('')).not.toContain('private endpoint');
  expect(lines.join('')).not.toContain('private body');
  expect(lines.join('')).not.toContain(subscription('one').keys.auth);
  expect(lines.join('')).not.toContain(userId);
  expect(await listAttentionNotices([runId])).toEqual([]);
  fail = false;
  await new AttentionRouter([destination], new Set()).scan();
  await new AttentionRouter([destination], new Set()).scan();
  expect(sender).toHaveBeenCalledTimes(4);
  expect((await listAttentionNotices([runId])).length).toBe(1);
});

test.each([404, 410])(
  '%i removes only the expired browser and still sends to every other subscriber',
  async status => {
    const sender = mock<typeof sendNotification>(async sub => {
      if (sub.endpoint.endsWith('/expired'))
        throw new WebPushError('gone', status, {}, '', sub.endpoint);
      return sent;
    });
    const destination = new WebPushDestination(new Set(), sender);
    await subscribeWebPush(destination, userId, subscription('expired'));
    await subscribeWebPush(destination, userId, subscription('live'));
    const runId = await pause('action', {
      wait: {
        kind: 'attention',
        owner: 'node',
        nodeId: 'hold',
        waitingSince: '2026-10-13T01:00:00.000Z',
        message: 'private action',
        pauseId: 'action',
      },
    });
    await new AttentionRouter([destination], new Set()).scan();
    expect(sender).toHaveBeenCalledTimes(2);
    for (const call of sender.mock.calls)
      expect(JSON.parse(String(call[1]))).toEqual({
        runId,
        workflowName: 'nightly',
        kind: 'attention',
      });
    expect((await listWebPushSubscriptions()).map(row => row.endpoint)).toEqual([
      subscription('live').endpoint,
    ]);
    expect((await listAttentionNotices([runId]))[0]?.data.key).toBe('hold:action');
  }
);

test('a failed ledger write retries after sending, and no subscribers write no rows', async () => {
  const sender = mock<typeof sendNotification>(async () => sent);
  const destination = new WebPushDestination(new Set(), sender);
  const router = new AttentionRouter([destination], new Set());
  await subscribeWebPush(destination, userId, subscription('one'));
  const runId = await pause();
  const db = getDatabase();
  const query = db.query.bind(db);
  const write = spyOn(db, 'query').mockImplementation(async (sql, params) => {
    if (
      sql.startsWith('INSERT INTO remote_agent_workflow_events') &&
      params?.[2] === 'attention_notice_sent'
    )
      throw new Error('disk unavailable');
    return query(sql, params);
  });
  try {
    await router.scan();
  } finally {
    write.mockRestore();
  }
  expect(sender).toHaveBeenCalledTimes(1);
  expect(await listAttentionNotices([runId])).toEqual([]);
  await router.scan();
  expect(sender).toHaveBeenCalledTimes(2);
  await db.query('DELETE FROM remote_agent_web_push_subscriptions');
  const other = await pause();
  await router.scan();
  expect(await listAttentionNotices([other])).toEqual([]);
});

test('inline plugin conversations and their originless children are excluded; web conversations are selected', async () => {
  const sender = mock<typeof sendNotification>(async () => sent);
  const inline = new Set(['fixture-chat']);
  const destination = new WebPushDestination(inline, sender);
  await subscribeWebPush(destination, userId, subscription('one'));
  const parent = await pause();
  const child = await pause();
  const web = await pause();
  const chatConversation = crypto.randomUUID();
  const webConversation = crypto.randomUUID();
  const db = getDatabase();
  for (const [id, platform] of [
    [chatConversation, 'fixture-chat'],
    [webConversation, 'web'],
  ])
    await db.query(
      'INSERT INTO remote_agent_conversations (id, platform_type, platform_conversation_id) VALUES ($1, $2, $3)',
      [id, platform, id]
    );
  await db.query(
    'UPDATE remote_agent_workflow_runs SET parent_conversation_id = $1 WHERE id = $2',
    [chatConversation, parent]
  );
  await db.query('UPDATE remote_agent_workflow_runs SET parent_run_id = $1 WHERE id = $2', [
    parent,
    child,
  ]);
  await db.query(
    'UPDATE remote_agent_workflow_runs SET parent_conversation_id = $1 WHERE id = $2',
    [webConversation, web]
  );
  await new AttentionRouter([destination], inline).scan();
  expect(sender).toHaveBeenCalledTimes(1);
  expect(webPushPayloadSchema.parse(JSON.parse(String(sender.mock.calls[0]?.[1]))).runId).toBe(web);
});

test('an inline conversation is pushed once when its pause notice was not delivered', async () => {
  const sender = mock<typeof sendNotification>(async () => sent);
  const inline = new Set(['fixture-chat']);
  const destination = new WebPushDestination(inline, sender);
  await subscribeWebPush(destination, userId, subscription('one'));
  const router = new AttentionRouter([destination], inline);
  const undelivered = await pause('now');
  const delivered = await pause('now');
  const staleFailure = await pause('now');
  const conversation = crypto.randomUUID();
  const db = getDatabase();
  await db.query(
    'INSERT INTO remote_agent_conversations (id, platform_type, platform_conversation_id) VALUES ($1, $2, $3)',
    [conversation, 'fixture-chat', conversation]
  );
  for (const id of [undelivered, delivered, staleFailure])
    await db.query(
      'UPDATE remote_agent_workflow_runs SET parent_conversation_id = $1 WHERE id = $2',
      [conversation, id]
    );
  const failed = (runId: string, occurrence: string) =>
    insertWorkflowEvent((sql, params) => db.query(sql, params), {
      workflow_run_id: runId,
      event_type: 'pause_notice_undelivered',
      step_name: 'review',
      data: { nodeId: 'review', occurrence, platform: 'fixture-chat' },
    });
  await router.scan();
  await failed(undelivered, 'now');
  await failed(staleFailure, 'earlier');
  await router.scan();
  await router.scan();
  expect(sender).toHaveBeenCalledTimes(1);
  expect(webPushPayloadSchema.parse(JSON.parse(String(sender.mock.calls[0]?.[1]))).runId).toBe(
    undelivered
  );
});

test('subscription routes require identity, validate shared schemas and create/delete idempotently', async () => {
  const app = new OpenAPIHono({ defaultHook: validationErrorHook });
  const transport = new SSETransport();
  const adapter = new WebAdapter(
    transport,
    new MessagePersistence((id, event) => transport.emit(id, event)),
    new WorkflowEventBridge(transport)
  );
  registerApiRoutes(app, adapter, new ConversationLockManager());
  const body = JSON.stringify(subscription('api'));
  const request = (method: string, identity: string | false = 'push-test-operator', data = body) =>
    app.request('/api/web-push/subscriptions', {
      method,
      headers: {
        'Content-Type': 'application/json',
        ...(identity ? { 'X-Archon-User': identity } : {}),
      },
      body: data,
    });
  for (const method of ['POST', 'DELETE']) expect((await request(method, false)).status).toBe(401);
  expect(
    (
      await request(
        'POST',
        'push-test-operator',
        JSON.stringify({ ...subscription('api'), endpoint: 'http://insecure.example' })
      )
    ).status
  ).toBe(400);
  expect(
    (
      await request(
        'POST',
        'push-test-operator',
        JSON.stringify({ ...subscription('api'), endpoint: 'not-a-url' })
      )
    ).status
  ).toBe(400);
  for (let i = 0; i < 2; i++) expect((await request('POST')).status).toBe(200);
  const ownedSubscriptions = await listWebPushSubscriptions();
  expect(ownedSubscriptions.length).toBe(1);
  expect((await request('DELETE', 'another-push-operator')).status).toBe(200);
  expect(await listWebPushSubscriptions()).toEqual(ownedSubscriptions);
  expect((await request('POST', 'another-push-operator')).status).toBe(200);
  expect(await listWebPushSubscriptions()).toEqual(ownedSubscriptions);
  for (let i = 0; i < 2; i++) expect((await request('DELETE')).status).toBe(200);
  expect(await listWebPushSubscriptions()).toEqual([]);
  transport.stop();
});

test('VAPID keys are stable and owner-only', () => {
  const first = loadVapidKeys();
  expect(loadVapidKeys()).toEqual(first);
  // POSIX-only: Windows does not honor 0600 file modes (statSync reports 0666).
  if (process.platform !== 'win32') {
    expect(statSync(join(root, 'web-push-vapid.json')).mode & 0o777).toBe(0o600);
  }
});

test('if every subscription expired, no delivery is recorded', async () => {
  const sender = mock<typeof sendNotification>(async sub => {
    throw new WebPushError('gone', 410, {}, '', sub.endpoint);
  });
  const destination = new WebPushDestination(new Set(), sender);
  await subscribeWebPush(destination, userId, subscription('expired'));
  const runId = await pause();
  const router = new AttentionRouter([destination], new Set());
  await router.scan();
  await router.scan();
  expect(sender).toHaveBeenCalledTimes(1);
  expect(await listAttentionNotices([runId])).toEqual([]);
  expect(await listWebPushSubscriptions()).toEqual([]);
});

test('malformed VAPID files do not expose their contents through parser errors', () => {
  writeFileSync(join(root, 'web-push-vapid.json'), 'recognizablePrivateKeyFixture', {
    mode: 0o600,
  });
  let thrown: unknown;
  try {
    loadVapidKeys();
  } catch (error) {
    thrown = error;
  }
  expect(thrown).toBeInstanceOf(Error);
  expect(String(thrown)).not.toContain('recognizablePrivateKey');
});

test('subscription primary keys are required on both database adapters', async () => {
  const sub = subscription('missing-id');
  await expect(
    getDatabase().query(
      `INSERT INTO remote_agent_web_push_subscriptions
    (id, user_id, endpoint, p256dh, auth) VALUES (NULL, $1, $2, $3, $4)`,
      [userId, sub.endpoint, sub.keys.p256dh, sub.keys.auth]
    )
  ).rejects.toThrow();
});

test('unreadable origins remain diagnostics during activation and valid notice delivery', async () => {
  const bad = await pause('bad');
  await getDatabase().query('UPDATE remote_agent_workflow_runs SET origin = $1 WHERE id = $2', [
    '[]',
    bad,
  ]);
  const stored = async () =>
    (
      await getDatabase().query(
        'SELECT status, origin FROM remote_agent_workflow_runs WHERE id = $1',
        [bad]
      )
    ).rows;
  const before = await stored();
  const valid = await pause('baseline');
  const sender = mock<typeof sendNotification>(async () => sent);
  const destination = new WebPushDestination(new Set(), sender);
  await subscribeWebPush(destination, userId, subscription('mixed'));
  expect(await listAttentionNotices([bad])).toEqual([]);
  expect(await listAttentionNotices([valid])).toHaveLength(1);
  const fresh = await pause('fresh');
  await new AttentionRouter([destination], new Set()).scan();
  expect(sender).toHaveBeenCalledTimes(1);
  expect(JSON.parse(String(sender.mock.calls[0]?.[1]))).toMatchObject({ runId: fresh });
  expect(await listAttentionNotices([bad])).toEqual([]);
  expect(await stored()).toEqual(before);
});

test('one stall is pushed once across scans, a restart and overlapping calls; a later stall is a new push', async () => {
  const sender = mock<typeof sendNotification>(async () => sent);
  const destination = new WebPushDestination(new Set(), sender);
  const open = await stall();
  await subscribeWebPush(destination, userId, subscription('one'));
  const scan = () => new AttentionRouter([destination], new Set()).scan();
  await scan();
  // Raised before the first browser subscribed.
  expect(sender).not.toHaveBeenCalled();

  const runId = await stall([openCall(), openCall({ toolCallId: 'two' })]);
  await scan();
  await scan();
  const pushed = { runId, workflowName: 'nightly', kind: 'stalled', nodeId: 'inspect' };
  expect(payloads(sender)).toEqual([{ ...pushed, tools: ['shell'] }]);

  // The stream never stopped being stalled, so another overdue call is the same stall, and
  // stays so once the call that raised it finishes.
  const later = openCall({
    toolCallId: 'three',
    name: 'web_search',
    raisedAt: '2026-12-07T03:20:00.000Z',
  });
  await setCalls(runId, [openCall(), later]);
  await scan();
  await setCalls(runId, [later]);
  await scan();
  expect(sender).toHaveBeenCalledTimes(1);

  await setCalls(runId, []);
  await scan();
  expect(sender).toHaveBeenCalledTimes(1);
  await setCalls(runId, [openCall({ raisedAt: '2026-12-07T04:10:00.000Z' })]);
  await scan();
  await scan();
  expect(payloads(sender).slice(1)).toEqual([{ ...pushed, tools: ['shell'] }]);

  // A stall alone owes no finish notice, also to a binary that knows only the baseline flag.
  expect((await listAttentionNotices([runId])).every(row => row.data.baseline === true)).toBe(true);
  await finish(runId);
  await finish(open);
  await scan();
  expect(sender).toHaveBeenCalledTimes(2);
});

test('a run pushed for a pause and a stall still gets its finish notice', async () => {
  const sender = mock<typeof sendNotification>(async () => sent);
  const destination = new WebPushDestination(new Set(), sender);
  await subscribeWebPush(destination, userId, subscription('one'));
  const router = new AttentionRouter([destination], new Set());
  const runId = await pause();
  await router.scan();
  await setCalls(runId, [openCall()]);
  owners.push(await startRunLiveOwner(runId));
  await router.scan();
  await finish(runId);
  await router.scan();
  await router.scan();
  expect(payloads(sender)).toMatchObject([
    { kind: 'attention' },
    { kind: 'stalled' },
    { kind: 'terminal' },
  ]);
});

test('a finish whose delivery failed is sent by a later router, and then its run is settled', async () => {
  let fail = false;
  const sender = mock<typeof sendNotification>(async sub => {
    if (fail) throw new WebPushError('down', 503, {}, '', sub.endpoint);
    return sent;
  });
  const destination = new WebPushDestination(new Set(), sender);
  await subscribeWebPush(destination, userId, subscription('one'));
  const router = new AttentionRouter([destination], new Set());
  const settled = async (runId: string): Promise<boolean> =>
    (
      await getDatabase().query(
        'SELECT 1 FROM remote_agent_workflow_runs WHERE id = $1 AND push_settled_end = completed_at',
        [runId]
      )
    ).rows.length === 1;
  const endLongAgo = async (runId: string): Promise<void> => {
    await finish(runId);
    await getDatabase().query(
      'UPDATE remote_agent_workflow_runs SET completed_at = $2 WHERE id = $1',
      [runId, '2026-12-01T00:00:00.000Z']
    );
  };
  const runId = await pause();
  await router.scan();
  // The item tracker records what it showed in the same ledger, and is owed no finish notice.
  const tracked = await pause();
  await insertWorkflowEvent(getDatabase().query.bind(getDatabase()), {
    workflow_run_id: tracked,
    event_type: 'attention_notice_sent',
    data: { destination: 'tracker:acme/app', key: 'terminal:0' },
  });
  await endLongAgo(runId);
  await endLongAgo(tracked);
  expect((await listNotifiedTerminalRuns()).map(run => run.id)).toEqual([runId]);

  fail = true;
  await router.scan();
  expect(await settled(tracked)).toBe(true);
  expect(await settled(runId)).toBe(false);
  fail = false;
  await new AttentionRouter([destination], new Set()).scan();
  expect(payloads(sender).at(-1)).toMatchObject({ runId, kind: 'terminal' });
  expect(await settled(runId)).toBe(true);
});

test('a stall whose process is gone, or that cleared before its turn to be sent, is not pushed', async () => {
  const runs: string[] = [];
  const sender = mock<typeof sendNotification>(async (_subscription, payload) => {
    const { runId } = webPushPayloadSchema.parse(JSON.parse(String(payload)));
    for (const other of runs.filter(id => id !== runId)) await setCalls(other, []);
    return sent;
  });
  const destination = new WebPushDestination(new Set(), sender);
  await subscribeWebPush(destination, userId, subscription('one'));
  const gone = await stall();
  await owners.pop()?.close();
  const router = new AttentionRouter([destination], new Set());
  await router.scan();
  expect(sender).not.toHaveBeenCalled();
  expect(await listAttentionNotices([gone])).toEqual([]);

  runs.push(await stall(), await stall());
  await router.scan();
  await router.scan();
  expect(sender).toHaveBeenCalledTimes(1);
});

test('a stall stays one when the first of its overdue calls finishes between two scans', async () => {
  const sender = mock<typeof sendNotification>(async () => sent);
  const destination = new WebPushDestination(new Set(), sender);
  await subscribeWebPush(destination, userId, subscription('one'));
  const runId = await stall([openCall(), laterCall]);
  await new AttentionRouter([destination], new Set()).scan();
  // One notice went out, so one of the two calls' rows says so.
  expect(
    (await listAttentionNotices([runId])).map(row => row.data.delivered).filter(Boolean)
  ).toEqual([true]);
  await setCalls(runId, [laterCall]);
  await new AttentionRouter([destination], new Set()).scan();
  expect(payloads(sender)).toMatchObject([{ runId, tools: ['shell', 'web_fetch'] }]);
});

test('a stall whose first call finished before its turn to be sent is sent with what is still open', async () => {
  const runs: string[] = [];
  const sender = mock<typeof sendNotification>(async (_subscription, payload) => {
    const { runId } = webPushPayloadSchema.parse(JSON.parse(String(payload)));
    for (const other of runs.filter(id => id !== runId)) await setCalls(other, [laterCall]);
    return sent;
  });
  const destination = new WebPushDestination(new Set(), sender);
  await subscribeWebPush(destination, userId, subscription('one'));
  runs.push(await stall([openCall(), laterCall]), await stall([openCall(), laterCall]));
  await new AttentionRouter([destination], new Set()).scan();
  expect(payloads(sender)).toMatchObject([
    { tools: ['shell', 'web_fetch'] },
    { tools: ['web_fetch'] },
  ]);
});

test('a stall is sent once when nobody can tell whether its owner is gone', async () => {
  const sender = mock<typeof sendNotification>(async () => sent);
  const destination = new WebPushDestination(new Set(), sender);
  await subscribeWebPush(destination, userId, subscription('one'));
  const runId = await pause();
  const owner = { ...currentExecutionOwner(), host: 'another-host' };
  await setCalls(runId, [openCall()], { [EXECUTION_OWNER_METADATA_KEY]: owner });
  const router = new AttentionRouter([destination], new Set());
  await router.scan();
  await router.scan();
  expect(payloads(sender)).toMatchObject([{ runId, kind: 'stalled' }]);
});

test('a run from a chat thread is not pushed for its pause, which the thread shows, but is for its stall', async () => {
  const sender = mock<typeof sendNotification>(async () => sent);
  const inline = new Set(['fixture-chat']);
  const destination = new WebPushDestination(inline, sender);
  await subscribeWebPush(destination, userId, subscription('one'));
  const runId = await pause();
  const conversation = crypto.randomUUID();
  const db = getDatabase();
  await db.query(
    'INSERT INTO remote_agent_conversations (id, platform_type, platform_conversation_id) VALUES ($1, $2, $3)',
    [conversation, 'fixture-chat', conversation]
  );
  await db.query(
    'UPDATE remote_agent_workflow_runs SET parent_conversation_id = $1 WHERE id = $2',
    [conversation, runId]
  );
  const router = new AttentionRouter([destination], inline);
  await router.scan();
  expect(sender).not.toHaveBeenCalled();
  await setCalls(runId, [openCall()]);
  owners.push(await startRunLiveOwner(runId));
  await router.scan();
  expect(payloads(sender)).toMatchObject([{ runId, kind: 'stalled' }]);
});

test('a browser gets one message per question a finished run left, and a chat channel none', async () => {
  const store = createWorkflowStore();
  const codebaseId = crypto.randomUUID();
  await getDatabase().query(
    `INSERT INTO remote_agent_codebases (id, name, default_cwd, ai_assistant_type)
     VALUES ($1, 'widgets', $2, 'claude')`,
    [codebaseId, root]
  );
  const leaveQuestions = async (workflow: string, questions: string[]): Promise<string> => {
    const run = await createWorkflowRun({
      workflow_name: workflow,
      user_message: '',
      item_key: 'issue-1',
      codebase_id: codebaseId,
      working_path: root,
    });
    await store.claimPendingWorkflowRun(run.id);
    await store.completeWorkflowRun(run.id, { duration_ms: 1 }, undefined, {
      asks: questions.map(question => ({
        question,
        context: 'private context',
        options: [
          { id: 'yes', does: 'd', cost: 'c' },
          { id: 'no', does: 'd', cost: 'c' },
        ],
        recommendation: null,
        artifacts: [],
      })),
    });
    return run.id;
  };
  await leaveQuestions('before', ['private old question']);
  await Bun.sleep(5);
  const sender = mock<typeof sendNotification>(async () => sent);
  const browsers = new WebPushDestination(new Set(), sender);
  await subscribeWebPush(browsers, userId, subscription('one'));
  const deliver = mock<PushDestination['deliver']>(async () => ({}));
  const chat: PushDestination = {
    id: 'chat',
    takesStalls: false,
    state: async () => 'active',
    deliver,
  };
  const runId = await leaveQuestions('plan', ['private one', 'private two']);
  const refs = (await store.listOpenItemAsks()).flatMap(ask =>
    'id' in ask && ask.runId === runId ? [`ask:${ask.id}`] : []
  );

  for (let scan = 0; scan < 3; scan++)
    await new AttentionRouter([browsers, chat], new Set()).scan();

  const payload = { runId, workflowName: 'plan', kind: 'attention' };
  expect(refs).toHaveLength(2);
  expect(payloads(sender)).toEqual(refs.map(ask => ({ ...payload, ask })));
  for (const message of payloads(sender))
    expect(webPushPayloadSchema.safeParse(message).success).toBe(true);
  expect(deliver).not.toHaveBeenCalled();
});
