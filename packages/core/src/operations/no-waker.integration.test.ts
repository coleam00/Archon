// @archon-test-isolated
/** What the install's `no_waker` item lists of the event, clock and attention rules and waiting starts of a home, and its `wake_job_failing` item. */
import { afterEach, beforeEach, expect, test } from 'bun:test';
import { mkdtempSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { currentProcessOwner } from '@archon/paths/process-owner';
import { trackTempRoots } from '@archon/paths/test-utils';
import { listAttentionQueue } from '@archon/workflows/attention-queue';
import type { PreparedWorkflowLaunch } from '@archon/workflows/schemas/resource-start';
import { closeDatabase, getDatabase, resetDatabase } from '../db/connection';
import { placeClockFile } from '../workflows/clock-rules.test-fixture';
import { writeEventFiles } from '../workflows/event-files.test-fixture';
import { eventWatchersPath } from '../workflows/event-watchers';
import { createWorkflowStore } from '../workflows/store-adapter';
import {
  recordWakePass,
  wakeLastPassPath,
  wakerPassPath,
  writeWakeLastPass,
} from '../workflows/wake-last-pass';
import { installNoWakerItems, operatorAttentionQueue } from './attention-queue';

const HOST = 'host';
const CODEBASE_ID = '33333333-3333-4333-8333-333333333333';
const LONG_AGO = '2026-01-01T00:00:00.000Z';
const trackTempRoot = trackTempRoots();
const saved = {
  ARCHON_HOME: process.env.ARCHON_HOME,
  DATABASE_URL: process.env.DATABASE_URL,
  ARCHON_TRIGGER_HOST: process.env.ARCHON_TRIGGER_HOST,
};

beforeEach(() => {
  process.env.ARCHON_HOME = trackTempRoot(mkdtempSync(join(tmpdir(), 'archon-no-waker-')));
  process.env.ARCHON_TRIGGER_HOST = HOST;
  delete process.env.DATABASE_URL;
  resetDatabase();
});
afterEach(async () => {
  await closeDatabase();
  for (const [name, value] of Object.entries(saved))
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
});

const listed = () => installNoWakerItems(createWorkflowStore(), 'wakes_none');

/** One source with one rule, `<id>-rule`, as `archon event add` leaves them. */
const addRule = (sourceInstanceId: string, observes = true) =>
  writeEventFiles([
    {
      sourceInstanceId,
      module: 'archon:github',
      config: {},
      ...(observes ? { observe: { everySeconds: 60 } } : {}),
      bindings: [{ binding: { bindingId: `${sourceInstanceId}-rule` } }],
    },
  ]);

test('a rule nothing reads is listed with the command that starts a waker, before and after a watch ran', async () => {
  expect(await listed()).toEqual([]);

  const { 'forge-rule': file } = await addRule('forge');
  // Only a webhook delivery starts the rule of a source that does not observe.
  await addRule('deliveries', false);
  // Only a watcher starts a clock or attention rule, whether or not one is due.
  const clock = await placeClockFile(process.env.ARCHON_HOME ?? '', { runAsUserId: 'operator' });
  const attention = await placeClockFile(process.env.ARCHON_HOME ?? '', {
    runAsUserId: 'operator',
    name: 'look',
    attention: { minIntervalSeconds: 60 },
  });
  const rules = [
    { sourceInstanceId: 'forge', bindingId: 'forge-rule', file },
    { sourceInstanceId: 'report', bindingId: 'report', file: clock },
    { sourceInstanceId: 'look', bindingId: 'look', file: attention },
  ];
  const wakeWith = expect.arrayContaining(['archon workflow wake schedule install']);
  expect(await listed()).toMatchObject([{ rules, starts: [], lastPass: null, wakeWith }]);

  await writeWakeLastPass(wakerPassPath('watch'), {
    at: LONG_AGO,
    pid: Bun.spawnSync([process.execPath, '--version']).pid,
    host: currentProcessOwner.host,
    ok: true,
    parts: {},
  });
  expect(await listed()).toMatchObject([{ rules, lastPass: LONG_AGO }]);
});

test("the operator's queue lists a wake job that keeps failing, unless another waker passes", async () => {
  const isolation = {
    findLatestByCodebaseAndWorkingPath: async () => null,
    listActive: async () => [],
  };
  const items = async () =>
    (
      await listAttentionQueue(
        operatorAttentionQueue(createWorkflowStore(), isolation, 'wakes_none')
      )
    ).filter(entry => 'kind' in entry && entry.kind === 'wake_job_failing');
  const at = new Date().toISOString();
  await writeWakeLastPass(wakeLastPassPath(), {
    at,
    pid: process.pid,
    host: currentProcessOwner.host,
    ok: false,
    parts: { wake: { at, ok: false, errors: ['disk full'] } },
    failing: { since: LONG_AGO, at, reason: 'disk full' },
  });
  expect(await items()).toMatchObject([
    {
      state: 'failing',
      since: LONG_AGO,
      cause: 'disk full',
      showWith: 'archon workflow wake schedule status',
    },
  ]);
  await recordWakePass('watch', true, []);
  expect(await items()).toEqual([]);
});

test('a rule with a fault is left to the item that reports the fault', async () => {
  const { 'forge-rule': file } = await addRule('forge');
  if (file === undefined) throw new Error('no binding file');
  // Two files with one id: which was meant cannot be known, so both have a fault.
  await writeFile(join(dirname(file), 'twin.json'), await Bun.file(file).text());
  expect(await listed()).toEqual([]);
});

test('a rule is not listed while a server that wakes no runs watches events, or once a one-shot wake is recorded', async () => {
  await addRule('forge');
  const now = new Date().toISOString();
  const { host, pid, instance } = currentProcessOwner;
  const record = { host, pid, instance, kind: 'server', startedAt: now, at: now };
  const path = join(eventWatchersPath(), `${instance}.json`);
  await mkdir(eventWatchersPath(), { recursive: true });
  await writeFile(path, JSON.stringify({ ...record, files: [], notices: [], bindings: [] }));
  expect(await listed()).toEqual([]);

  await writeFile(
    path,
    JSON.stringify({ ...record, stoppedAt: now, files: [], notices: [], bindings: [] })
  );
  expect(await listed()).toHaveLength(1);
  await recordWakePass('once', true, []);
  expect(await listed()).toEqual([]);
});

/** Admits a start on `resource` in checkout `cwd`, or queues it; returns its request id. */
async function admit(
  store: ReturnType<typeof createWorkflowStore>,
  resource: string,
  cwd: string
): Promise<string> {
  const id = crypto.randomUUID();
  const launch: PreparedWorkflowLaunch = {
    version: 2,
    run: { id, workflow_name: 'test', codebase_id: CODEBASE_ID, user_message: '', metadata: {} },
    execution: { cwd, conversationId: id, isolation: { kind: 'in-place' } },
  };
  await store.admitResourceStart({
    resource,
    capacity: 1,
    hostId: HOST,
    overlap: 'queue',
    launch,
  });
  return id;
}

/** The store with the one project the starts are in. */
async function storeWithProject() {
  await getDatabase().query(
    `INSERT INTO remote_agent_codebases (id, name, default_cwd, ai_assistant_type) VALUES ($1, 'test', '/tmp/test', 'claude')`,
    [CODEBASE_ID]
  );
  return createWorkflowStore();
}

const waitingFor = (requestId: string) => [
  { continuations: [], rules: [], starts: [{ kind: 'queued', requestId }] },
];

test('a queued start is listed only while no run is live, no hold keeps it and its host has no failed drain', async () => {
  const store = await storeWithProject();
  const holder = await admit(store, 'pool', '/tmp/test/a');
  const queued = await admit(store, 'pool', '/tmp/test/b');

  // The holder's end drains the host.
  expect(await listed()).toEqual([]);
  await store.claimPendingWorkflowRun(holder);
  await store.completeWorkflowRun(holder, { duration_ms: 1 });
  expect(await listed()).toMatchObject(waitingFor(queued));

  await store.setHold({ target: { scope: 'install' }, setBy: 'operator', reason: null });
  expect(await listed()).toEqual([]);
  await store.withdrawHold({ scope: 'install' });
  expect(await listed()).toMatchObject(waitingFor(queued));

  // `drain_failed` lists it now.
  await store.recordHostDrain({ hostId: HOST, failure: { cause: 'broken' } });
  expect(await listed()).toEqual([]);
});

test('a start queued behind a paused run is not listed until that run ends, since no waker could start it', async () => {
  const store = await storeWithProject();
  // Each on a resource of its own, so only the checkout they share holds the second.
  const holder = await admit(store, 'first', '/tmp/test/shared');
  const queued = await admit(store, 'second', '/tmp/test/shared');
  await store.claimPendingWorkflowRun(holder);
  await store.pauseWorkflowRunForWait(
    holder,
    {
      owner: 'node',
      nodeId: 'later',
      kind: 'time',
      pauseId: 'later',
      waitingSince: new Date().toISOString(),
      resumeAt: new Date(Date.now() + 3_600_000).toISOString(),
    },
    { kind: 'started', stepName: 'later' }
  );
  expect((await store.getWorkflowRun(holder))?.status).toBe('paused');
  expect((await store.listQueuedStartsOffHosts([])).map(start => start.requestId)).toEqual([
    queued,
  ]);
  expect(await listed()).toEqual([]);

  await store.cancelWorkflowRun(holder);
  expect(await listed()).toMatchObject(waitingFor(queued));
});
