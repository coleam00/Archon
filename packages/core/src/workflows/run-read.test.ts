/**
 * What a failed read costs the read of one run (`run-read`), over the SQL store: a fact beside the
 * run is null and named in `unread`, and the rest of the run is there; the run's history is not
 * optional. What the read says when nothing fails is the conformance suite's (`run-get`).
 */
import { afterEach, beforeEach, expect, test } from 'bun:test';
import { mkdtempSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { trackTempRoots } from '@archon/paths/test-utils';
import { runDocument, type RunDocument } from '@archon/workflows/run-document';
import { CAPACITY_WAIT_METADATA_KEY } from '@archon/workflows/schemas/run-metadata';
import type { WorkflowWaitContext } from '@archon/workflows/schemas/workflow-run';
import { closeDatabase, resetDatabase } from '../db/connection';
import { registerFolder } from '../handlers/clone';
import { RunHistoryError, runReader } from './run-read';
import { createSqlWorkflowHost } from './sql-host';

const track = trackTempRoots();
const saved = { home: process.env.ARCHON_HOME, url: process.env.DATABASE_URL };
const restore = (name: string, value: string | undefined): void => {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
};
let home = '';

beforeEach(() => {
  home = track(realpathSync(mkdtempSync(join(tmpdir(), 'archon-run-read-'))));
  process.env.ARCHON_HOME = home;
  delete process.env.DATABASE_URL;
  resetDatabase();
});
afterEach(async () => {
  await closeDatabase();
  restore('ARCHON_HOME', saved.home);
  restore('DATABASE_URL', saved.url);
});

const fails = async (): Promise<never> => {
  throw new Error('this read fails');
};
const SINCE = '2026-12-01T00:00:00.000Z';
const at = { owner: 'node', nodeId: 'gate', pauseId: 'pause-1', waitingSince: SINCE } as const;

/** A run paused at `wait`, whose row names a receipt and a full resource. */
async function paused(wait: WorkflowWaitContext) {
  const host = createSqlWorkflowHost();
  const { store } = host.deps;
  const { codebaseId } = await registerFolder(host.records.codebases, home, 'project');
  const run = await store.createWorkflowRun({
    workflow_name: 'build',
    user_message: 'Fix it',
    codebase_id: codebaseId,
    metadata: {
      resource_start: { receiptId: crypto.randomUUID(), bindingId: 'asked' },
      [CAPACITY_WAIT_METADATA_KEY]: { since: SINCE },
    },
  });
  await store.claimPendingWorkflowRun(run.id, home);
  await store.pauseWorkflowRunForWait(run.id, wait, { kind: 'started', stepName: 'gate' });
  const read = async (): Promise<RunDocument> => {
    const named = await runReader({ store, ...host.records }).read(run.id);
    if (named.kind !== 'run') throw new Error(`read a ${named.kind}`);
    return runDocument(named.read, { verbose: false });
  };
  return { host, store, read, runId: run.id };
}

test('a fact that does not read is null and named, and the rest of the run is there', async () => {
  const { host, store, read } = await paused({ ...at, kind: 'time', resumeAt: SINCE });
  expect((await read()).unread).toEqual([]);

  Object.assign(store, {
    getStartReceipt: fails,
    findAdoptingRuns: fails,
    findChildRuns: fails,
    getResourceStartRequest: fails,
  });
  host.records.isolation.listByCodebase = fails;
  expect(await read()).toMatchObject({
    status: 'paused',
    message: 'Fix it',
    requestedBy: null,
    links: { continues: null, continuedBy: null, unfinishedSubRuns: null },
    checkout: { path: home, exists: true, branch: null },
    waits: { on: { kind: 'time', node: 'gate' }, capacity: null },
    attentionItems: [],
    unread: [
      'requestedBy',
      'links.continuedBy',
      'links.unfinishedSubRuns',
      'checkout.branch',
      'waits.capacity',
    ],
  });
});

test('needs that do not read are null, never the empty list of a run that needs nothing', async () => {
  const { store, read } = await paused({
    ...at,
    kind: 'attention',
    form: 'approval',
    message: 'Ship it?',
  });
  expect((await read()).attentionItems).toMatchObject([{ kind: 'ask' }]);
  store.listAttentionClaims = fails;
  expect(await read()).toMatchObject({
    waits: { on: { kind: 'question', node: 'gate' } },
    attentionItems: null,
    unread: ['attentionItems'],
  });
});

test('a run whose events do not read is not shown as one without any', async () => {
  const { store, read } = await paused({ ...at, kind: 'time', resumeAt: SINCE });
  store.listWorkflowEvents = fails;
  await expect(read()).rejects.toBeInstanceOf(RunHistoryError);
});

test('a failed run whose way on does not read is not shown as one that can be resumed', async () => {
  const { store, read, runId } = await paused({ ...at, kind: 'time', resumeAt: SINCE });
  await store.resumeWorkflowRun(runId);
  await store.failWorkflowRun(runId, 'boom');
  expect((await read()).unread).toEqual([]);
  store.readRunRepair = fails;
  expect(await read()).toMatchObject({
    status: 'failed',
    refusedResume: null,
    unread: ['refusedResume'],
  });
});
