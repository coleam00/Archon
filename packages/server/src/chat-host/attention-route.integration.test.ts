// @archon-test-postgres
import { unusedOperatorDeps } from '@archon/core/test/operator-deps';
import { Pool } from 'pg';
import { afterEach, beforeEach, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ChatAttentionNoticeRequest } from '@archon/chat-contract';
import { closeDatabase, getDatabase, resetDatabase } from '@archon/core/db/connection';
import { createWorkflowRun } from '@archon/core/db/workflows';
import { listAttentionNotices } from '@archon/core/db/workflow-events';
import { withRunLiveOwner } from '@archon/core/services/run-live-owner';
import { ConversationLockManager } from '@archon/core/utils/conversation-lock';
import { removeTempTree, testTimeout } from '@archon/paths/test-utils';
import { AttentionRouter, type PushDestination } from '../services/attention-router';
import { createChatHost } from './runtime';
import { descriptor, stallDescriptor } from './fixtures/descriptor';

let root: string;
let savedHome: string | undefined;
let savedDatabase: string | undefined;
let userId: string;
const postgresUrl = process.env.ARCHON_TEST_PG_URL;
let postgresAdmin: Pool | undefined;
let scratchDatabase: string | undefined;
beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'archon-chat-route-test-'));
  savedHome = process.env.ARCHON_HOME;
  savedDatabase = process.env.DATABASE_URL;
  process.env.ARCHON_HOME = root;
  process.env.DATABASE_URL = '';
  if (postgresUrl) {
    postgresAdmin = new Pool({ connectionString: postgresUrl });
    scratchDatabase = `archon_chat_route_${crypto.randomUUID().replaceAll('-', '')}`;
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
  if (savedHome === undefined) delete process.env.ARCHON_HOME;
  else process.env.ARCHON_HOME = savedHome;
  if (savedDatabase === undefined) delete process.env.DATABASE_URL;
  else process.env.DATABASE_URL = savedDatabase;
  await removeTempTree(root);
});

async function pause(metadata: Record<string, unknown>): Promise<string> {
  const run = await createWorkflowRun({
    workflow_name: 'nightly',
    user_message: 'private input',
    origin: { userId },
  });
  await setRun(run.id, 'paused', metadata);
  return run.id;
}
async function setRun(id: string, status: string, metadata: Record<string, unknown>) {
  await getDatabase().query(
    'UPDATE remote_agent_workflow_runs SET status = $1, metadata = $2 WHERE id = $3',
    [status, JSON.stringify(metadata), id]
  );
}
const review = (pauseId: string) => ({
  wait: {
    kind: 'attention',
    owner: 'node',
    nodeId: 'review',
    waitingSince: '2026-10-13T01:00:00.000Z',
    message: 'Ship it?',
    pauseId,
    form: 'select',
    options: [{ id: 'ship', label: 'Ship' }, { id: 'rework' }],
  },
});
const routes = [
  { platform: 'fixture-chat', destination: 'ops' },
  { platform: 'missing-chat', destination: 'ops' },
];
/** The fixture plugin appends each notice request it receives to this file. */
function noticeLog() {
  const file = join(root, 'notices.jsonl');
  writeFileSync(file, '');
  const received = (): ChatAttentionNoticeRequest[] =>
    readFileSync(file, 'utf8')
      .split('\n')
      .filter(line => line.startsWith('{'))
      .map(line => JSON.parse(line) as ChatAttentionNoticeRequest);
  return { file, received };
}
async function untilLive(route: PushDestination) {
  const deadline = Date.now() + testTimeout(5000);
  while ((await route.state()) !== 'active') {
    if (Date.now() > deadline) throw new Error('Chat plugin did not become live');
    await new Promise(resolve => setTimeout(resolve, 10));
  }
}

test(
  'a chat route is quiet on activation, sends one notice per occurrence across scans and restart, and threads the terminal follow-up',
  async () => {
    const { file, received } = noticeLog();
    const stale = await pause(review('stale'));
    const host = createChatHost(
      [
        {
          descriptor,
          argv: [process.execPath, `${import.meta.dir}/fixtures/plugin.ts`, 'attention', file],
        },
      ],
      {},
      new ConversationLockManager(),
      new Map(),
      [],
      unusedOperatorDeps,
      { routes, inlinePlatforms: new Set() }
    );
    const [route, missing] = host.attentionDestinations;
    await Promise.all(host.attentionDestinations.map(destination => destination.activate()));
    host.start();
    try {
      await untilLive(route);
      const router = new AttentionRouter(host.attentionDestinations, new Set());
      await router.scan();
      expect(received()).toEqual([]);
      expect((await listAttentionNotices([stale])).map(row => row.data)).toEqual([
        { destination: 'fixture-chat:ops', key: 'review:stale', baseline: true },
      ]);
      expect(router.health()).toEqual([
        { id: 'fixture-chat:ops', state: 'active' },
        { id: 'missing-chat:ops', state: 'misconfigured' },
      ]);

      const reviewing = await pause(review('first'));
      const waiting = await pause({
        wait: {
          kind: 'attention',
          owner: 'node',
          nodeId: 'hold',
          waitingSince: '2026-10-13T01:00:00.000Z',
          message: 'Pick a base',
          pauseId: 'w1',
          form: 'select',
          options: [{ id: 'use-main' }, { id: 'use-dev', label: 'Dev' }],
        },
      });
      await Promise.all([router.scan(), router.scan()]);
      await router.scan();
      await new AttentionRouter(host.attentionDestinations, new Set()).scan();
      const opened = received();
      expect(opened.map(request => request.notice)).toEqual(
        expect.arrayContaining([
          {
            type: 'attention',
            runId: reviewing,
            workflowName: 'nightly',
            nodeId: 'review',
            pauseId: 'first',
            ref: `${reviewing}:first`,
            message: 'Ship it?',
            form: 'select',
            options: [{ id: 'ship', label: 'Ship' }, { id: 'rework' }],
            cliAnswer: {
              command: `archon workflow answer --ref ${reviewing}:first`,
              see: `archon workflow attention ${reviewing}`,
              choices: [
                {
                  label: 'Ship (ship)',
                  command: `archon workflow answer --ref ${reviewing}:first --choose ship [--text <text>]`,
                },
                {
                  label: 'rework',
                  command: `archon workflow answer --ref ${reviewing}:first --choose rework [--text <text>]`,
                },
              ],
            },
          },
          {
            type: 'attention',
            runId: waiting,
            workflowName: 'nightly',
            nodeId: 'hold',
            pauseId: 'w1',
            ref: `${waiting}:w1`,
            message: 'Pick a base',
            form: 'select',
            options: [{ id: 'use-main' }, { id: 'use-dev', label: 'Dev' }],
            cliAnswer: {
              command: `archon workflow answer --ref ${waiting}:w1`,
              see: `archon workflow attention ${waiting}`,
              choices: [
                {
                  label: 'use-main',
                  command: `archon workflow answer --ref ${waiting}:w1 --choose use-main [--text <text>]`,
                },
                {
                  label: 'Dev (use-dev)',
                  command: `archon workflow answer --ref ${waiting}:w1 --choose use-dev [--text <text>]`,
                },
              ],
            },
          },
        ])
      );
      expect(opened.length).toBe(2);
      expect(opened.every(request => request.destination === 'ops')).toBe(true);
      expect(opened.some(request => request.conversationId !== undefined)).toBe(false);

      await setRun(reviewing, 'paused', review('second'));
      await router.scan();
      await router.scan();
      expect(received().length).toBe(3);
      const rows = await listAttentionNotices([reviewing]);
      expect(rows.map(row => row.data.destination)).toEqual([
        'fixture-chat:ops',
        'fixture-chat:ops',
      ]);
      const threadOfSecond = rows[1]?.data.conversationId;
      expect(threadOfSecond).toMatch(/^thread-\d+$/);

      await setRun(reviewing, 'completed', { total_cost_usd: 0.5 });
      await router.scan();
      await router.scan();
      const all = received();
      expect(all.length).toBe(4);
      expect(all[3]).toEqual({
        destination: 'ops',
        conversationId: threadOfSecond,
        notice: {
          type: 'terminal',
          runId: reviewing,
          workflowName: 'nightly',
          status: 'completed',
          totalCostUsd: 0.5,
        },
      });
      expect((await listAttentionNotices([reviewing])).length).toBe(3);

      // A restart re-activates the route; once it has ledger rows, a pause opened while the
      // server was down is sent, not baselined.
      const openedWhileDown = await pause(review('while-down'));
      await route.activate();
      await router.scan();
      expect(received().length).toBe(5);
      expect((await listAttentionNotices([openedWhileDown])).map(row => row.data)).toEqual([
        {
          destination: 'fixture-chat:ops',
          key: 'review:while-down',
          conversationId: expect.any(String),
        },
      ]);
      expect(await missing.state()).toBe('misconfigured');
    } finally {
      await host.stop();
    }
  },
  testTimeout(15000)
);

test('a route whose plugin lacks the capability is misconfigured and activation writes nothing', async () => {
  const stale = await pause(review('stale'));
  const { attentionDestinations } = createChatHost(
    [
      {
        descriptor: {
          ...descriptor,
          capabilities: {},
        },
        argv: [process.execPath],
      },
    ],
    {},
    new ConversationLockManager(),
    new Map(),
    [],
    unusedOperatorDeps,
    { routes: routes.slice(0, 1), inlinePlatforms: new Set() }
  );
  const [route] = attentionDestinations;
  await route.activate();
  expect(await route.state()).toBe('misconfigured');
  expect(await listAttentionNotices([stale])).toEqual([]);
});

test.each([
  { mode: 'attention', takesStalls: false },
  { mode: 'stalls', takesStalls: true },
])(
  'a plugin is sent stalls only when it declares stallNotices: $mode',
  async ({ mode, takesStalls }) => {
    const { file, received } = noticeLog();
    const host = createChatHost(
      [
        {
          descriptor: takesStalls ? stallDescriptor : descriptor,
          argv: [process.execPath, `${import.meta.dir}/fixtures/plugin.ts`, mode, file],
        },
      ],
      {},
      new ConversationLockManager(),
      new Map(),
      [],
      unusedOperatorDeps,
      { routes: routes.slice(0, 1), inlinePlatforms: new Set() }
    );
    const [route] = host.attentionDestinations;
    await route.activate();
    host.start();
    try {
      await untilLive(route);
      const router = new AttentionRouter(host.attentionDestinations, new Set());
      const runId = await pause(review('first'));
      await router.scan();
      const told = (await listAttentionNotices([runId])).map(row => row.data);
      await setRun(runId, 'running', {
        tool_call_attention: [
          {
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
          },
        ],
      });
      await withRunLiveOwner(runId, {}, async () => {
        await router.scan();
        await router.scan();
      });
      expect(received().slice(1)).toEqual(
        takesStalls
          ? [
              {
                destination: 'ops',
                notice: {
                  type: 'stalled',
                  runId,
                  workflowName: 'nightly',
                  nodeId: 'inspect',
                  quietSince: '2026-12-07T02:36:00.000Z',
                  tools: ['shell'],
                },
              },
            ]
          : []
      );
      expect((await listAttentionNotices([runId])).length).toBe(takesStalls ? 2 : 1);

      // The finish notice answers the pause, so it goes to the pause's thread.
      await setRun(runId, 'completed', {});
      await router.scan();
      expect(received().at(-1)).toMatchObject({
        conversationId: told[0]?.conversationId,
        notice: { type: 'terminal', runId },
      });
    } finally {
      await host.stop();
    }
  },
  testTimeout(15000)
);
