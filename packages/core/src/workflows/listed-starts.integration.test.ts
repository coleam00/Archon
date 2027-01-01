// @archon-test-isolated
/** The open starts with no run, read from a real store as the console's run list reads them. */
import { afterEach, beforeEach, expect, test } from 'bun:test';
import { mkdir, mkdtemp, realpath, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { projectKeyForCodebase } from '@archon/paths/archon-paths';
import { removeTempTree } from '@archon/paths/test-utils';
import { registerBuiltinProviders } from '@archon/providers/in-process';
import { OPERATOR_START_SOURCE_ACTOR } from '@archon/workflows/schemas/resource-start';
import { closeDatabase, getDatabase, resetDatabase } from '../db/connection';
import { registerFolder } from '../handlers/clone';
import { setPlatformPolicies } from '../platforms/registry';
import { type ListedStartsQuery, readListedStarts } from './listed-starts';
import { drainResourceStartHost } from './resource-start-host';
import { createSqlWorkflowHost } from './sql-host';

const USER_ID = '22222222-2222-4222-8222-222222222222';
const saved = { home: process.env.ARCHON_HOME, url: process.env.DATABASE_URL };
let root = '';

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), 'archon-listed-starts-')));
  process.env.ARCHON_HOME = root;
  delete process.env.DATABASE_URL;
  resetDatabase();
  registerBuiltinProviders();
  setPlatformPolicies([]);
  await getDatabase().query(
    `INSERT INTO remote_agent_users (id, display_name) VALUES ($1, 'Test')`,
    [USER_ID]
  );
});

afterEach(async () => {
  await closeDatabase();
  if (saved.home === undefined) delete process.env.ARCHON_HOME;
  else process.env.ARCHON_HOME = saved.home;
  if (saved.url === undefined) delete process.env.DATABASE_URL;
  else process.env.DATABASE_URL = saved.url;
  await removeTempTree(root);
});

async function setup() {
  const project = join(root, 'project');
  await mkdir(join(project, '.archon/workflows'), { recursive: true });
  await writeFile(
    join(project, '.archon/workflows/held.yaml'),
    'name: held\ndescription: Held start\nworktree:\n  enabled: false\nnodes:\n  - id: a\n    bash: echo held\n'
  );
  const host = createSqlWorkflowHost();
  const { store } = host.deps;
  const { codebaseId } = await registerFolder(host.records.codebases, project, 'project');
  const codebase = await host.records.codebases.findCodebaseByDefaultCwd(project);
  if (codebase === null) throw new Error('The project did not register');

  /** Records a start of `held` on `itemKey`; gives its receipt and its id. */
  const accept = async (itemKey: string, retries?: string) => {
    const receiptId = crypto.randomUUID();
    await store.acceptStartReceipt({
      receipt: {
        id: receiptId,
        sourceInstanceId: OPERATOR_START_SOURCE_ACTOR,
        deliveryId: null,
        contentDigest: receiptId,
        receivedAt: new Date().toISOString(),
        occurredAt: null,
        sourceActor: { source: OPERATOR_START_SOURCE_ACTOR, id: receiptId },
        itemKey,
        ...(retries === undefined ? {} : { retries }),
      },
      outcome: 'matched',
      bindings: [
        {
          bindingId: 'binding',
          bindingRevision: null,
          hostId: 'host',
          runAsUserId: USER_ID,
          resource: 'pool',
          capacity: 1,
          overlap: 'queue',
          launch: {
            cwd: project,
            workflowName: 'held',
            inputs: {},
            isolation: { kind: 'in-place' },
          },
        },
      ],
    });
    const start = { receiptId, bindingId: 'binding' };
    const id = (await store.getStartReceipt(receiptId))?.bindings[0]?.startId;
    if (id == null) throw new Error('The start has no id');
    return { ...start, id, owner: { ...start, ownerId: 'owner' } };
  };
  const refuse = async (itemKey: string) => {
    const start = await accept(itemKey);
    await store.claimStartBindingPreparation(start.owner);
    await store.failStartBindingPreparation({
      ...start.owner,
      error: 'launch_preparation_failed',
      refusal: 'workflow_unknown',
      problem: `no ${itemKey}`,
    });
    return start;
  };
  const list = (query: Partial<ListedStartsQuery> = {}) =>
    readListedStarts(
      { store, codebases: host.records.codebases },
      { limit: 50, offset: 0, ...query }
    );
  const drain = () =>
    drainResourceStartHost({ ...host, hostId: 'host', startAdmitted: async () => null });
  const projectKey = projectKeyForCodebase(codebase, project);
  return { store, codebaseId, projectKey, accept, refuse, list, drain };
}

test('a start on a held item is listed with its hold, and is a run under the same id once it is lifted', async () => {
  const { store, codebaseId, projectKey, accept, list, drain } = await setup();
  const target = { scope: 'item', projectKey, key: 'issue-1' } as const;
  await store.setHold({ target, setBy: 'the-holder', reason: null });
  const { id } = await accept('issue-1');
  await drain();

  const { waiting } = await list({ codebaseId, search: 'ISSUE-1' });
  expect(waiting).toMatchObject([
    { id, status: 'pending', workflow: 'held', itemKey: 'issue-1', project: { id: codebaseId } },
  ]);
  expect(waiting[0]?.lines.join()).toContain('the-holder');
  expect((await list({ codebaseId: 'another' })).waiting).toEqual([]);
  expect((await list({ search: 'issue-2' })).waiting).toEqual([]);
  await getDatabase().query(
    `INSERT INTO remote_agent_items (project_key, key, title) VALUES ($1, 'issue-1', 'Version history')
      ON CONFLICT (project_key, key) DO UPDATE SET title = excluded.title`,
    [projectKey]
  );
  expect((await list({ search: 'version HIST' })).waiting).toMatchObject([{ id }]);

  await store.withdrawHold(target);
  await drain();
  expect((await list()).waiting).toEqual([]);
  expect(await store.getWorkflowRun(id)).toMatchObject({ id, status: 'pending' });
});

test('each open start is listed where it stands, and one that ended is not', async () => {
  const { store, accept, refuse, list, drain } = await setup();
  // The first takes the one slot, so the second queues behind its run.
  await accept('issue-1');
  const queued = await accept('issue-2');
  await drain();
  const preparing = await accept('issue-3');
  await store.claimStartBindingPreparation(preparing.owner);
  const damaged = await accept('issue-4');
  await getDatabase().query(
    `UPDATE remote_agent_start_receipt_bindings SET intent = '{' WHERE receipt_id = $1`,
    [damaged.receiptId]
  );
  const withdrawn = await accept('issue-5');
  await store.withdrawStartBinding({
    receiptId: withdrawn.receiptId,
    bindingId: withdrawn.bindingId,
    from: 'unprepared',
    act: { via: 'cli', by: null, byProof: null, fromRun: null },
  });
  const refused = await refuse('issue-6');
  const retried = await refuse('issue-7');
  const retry = await accept('issue-7', retried.receiptId);

  const listed = await list();
  expect(Object.fromEntries(listed.waiting.map(({ id, status }) => [id, status]))).toEqual({
    [queued.id]: 'queued',
    [preparing.id]: 'preparing',
    [damaged.id]: 'unreadable',
    [retry.id]: 'pending',
  });
  expect(listed.refused.total).toBe(1);
  expect(listed.refused.starts).toMatchObject([
    { id: refused.id, status: 'refused', refusedAt: expect.any(String) },
  ]);
  expect(listed.refused.starts[0]?.lines.join()).toContain('no issue-6');

  const later = new Date(Date.now() + 60_000);
  expect((await list({ refusedAfter: later })).refused).toEqual({ starts: [], total: 0 });
  expect((await list({ offset: 1 })).refused).toEqual({ starts: [], total: 1 });
});

test('a refused start that a later run on its item replaced is not listed, when no end was stored', async () => {
  const { store, accept, refuse, list, drain } = await setup();
  const refused = await refuse('issue-1');
  const other = await refuse('issue-2');
  const later = await accept('issue-1');
  await drain();
  expect(await store.getWorkflowRun(later.id)).toMatchObject({ id: later.id });
  // As an older binary leaves it, which recorded the later work and no end of the refusal.
  await getDatabase().query(
    `UPDATE remote_agent_start_receipt_bindings
        SET preparation_status = 'rejected', runs_seen_recorded = TRUE, replaced_at = NULL, replaced_by = NULL
      WHERE receipt_id = $1`,
    [refused.receiptId]
  );

  const { starts, total } = (await list()).refused;
  expect(starts.map(({ id }) => id)).toEqual([other.id]);
  expect(total).toBe(1);
});
