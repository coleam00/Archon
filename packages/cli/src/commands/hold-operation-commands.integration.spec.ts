// @archon-test-isolated
import '../test-support/in-process-executor';
import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test';
import { mkdir, mkdtemp, readFile, realpath, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import type { OperatorOperationName } from '@archon/core/operations/operator-operations';
import type { WorkflowHost } from '@archon/core/workflows/host-store';
import { removeTempTree } from '@archon/paths/test-utils';
import { registerBuiltinProviders } from '@archon/providers/in-process';
import { setPlatformPolicies } from '@archon/core/platforms/registry';
import { closeDatabase, getDatabase, resetDatabase } from '@archon/core/db/connection';
import { createSqlWorkflowHost } from '@archon/core/workflows/sql-host';
import { registerFolder } from '@archon/core/handlers/clone';
import { operationTextStore } from '../test-support/operation-text-store';
import { captureCli } from '../test-support/command';
import { failNextHandOff, queuedStarts } from '../test-support/in-process-executor';
import { operatorOperationCommand } from './operator-operations';
import { holdOperationEntries } from '@archon/core/operations/hold-operations';
import { projectRefOf } from '@archon/core/operations/attention-queue';
import { claimQuietHome } from '@archon/core/operations/home-quiet';
import { invokeOperation, type ResultOf } from '@archon/core/operations/operation';
import { HOLD_OPERATION_TEXT } from './hold-operation-text';
import { triggerCommand } from './trigger';
import { listLiveRuns, readHeldStarts } from '@archon/core/workflows/live-runs';
import { workflowStatusCommand } from './workflow-query';

const saved = {
  home: process.env.ARCHON_HOME,
  database: process.env.DATABASE_URL,
  user: process.env.ARCHON_USER_ID,
  triggerHost: process.env.ARCHON_TRIGGER_HOST,
};
let root = '';

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'archon-hold-'));
  process.env.ARCHON_HOME = join(root, 'home');
  process.env.ARCHON_USER_ID = 'operator';
  // The install's own host is the one its trigger files name, never this machine's name.
  process.env.ARCHON_TRIGGER_HOST = 'host';
  delete process.env.DATABASE_URL;
  resetDatabase();
});

afterEach(async () => {
  await closeDatabase();
  for (const [key, value] of [
    ['ARCHON_HOME', saved.home],
    ['DATABASE_URL', saved.database],
    ['ARCHON_USER_ID', saved.user],
    ['ARCHON_TRIGGER_HOST', saved.triggerHost],
  ] as const) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  await removeTempTree(root);
});

/** Run `call` and return each JSON document it wrote to stdout; its stderr is kept quiet. */
async function captured(call: () => Promise<unknown>): Promise<unknown[]> {
  const chunks: string[] = [];
  const stdout = spyOn(process.stdout, 'write').mockImplementation(((
    chunk: unknown,
    callback?: () => void
  ) => {
    chunks.push(String(chunk));
    callback?.();
    return true;
  }) as typeof process.stdout.write);
  const stderr = spyOn(process.stderr, 'write').mockImplementation(
    (() => true) as typeof process.stderr.write
  );
  try {
    await call();
  } finally {
    stdout.mockRestore();
    stderr.mockRestore();
  }
  // `writeJsonLine` writes each document whole, pretty-printed; log records share the stream.
  return chunks
    .map(chunk => JSON.parse(chunk) as unknown)
    .filter(doc => !(typeof doc === 'object' && doc !== null && 'level' in doc && 'msg' in doc));
}

async function jsonLines(call: () => Promise<unknown>): Promise<unknown[]> {
  return captured(call);
}

/**
 * `archon hold <action> --json` with `flags`, through the operator table as it ships: its exit
 * status and its JSON. A withdrawal's or an allow's drain hands each start it
 * admits to the in-process executor (`queuedStarts`).
 */
async function holdOp(
  host: WorkflowHost,
  name: Extract<OperatorOperationName, `hold${string}`>,
  flags: Record<string, string | true>
): Promise<{ status: number; json: unknown }> {
  let status = -1;
  const docs = await captured(async () => {
    status = await operatorOperationCommand(host, name, flags, true, process.env);
  });
  return { status, json: docs[0] };
}

/**
 * A registered folder project with a workflow that prepares, and a trigger file on this
 * install naming host `host`: `config` fires it, and `triggerFile` writes another.
 */
async function firedProject() {
  registerBuiltinProviders();
  setPlatformPolicies([]);
  const project = join(await realpath(root), 'project');
  await mkdir(join(project, '.archon/workflows'), { recursive: true });
  await writeFile(
    join(project, '.archon/workflows/portable.yaml'),
    'name: portable\ndescription: Held\nworktree:\n  enabled: false\nnodes:\n  - id: a\n    bash: echo done\n'
  );
  const host = createSqlWorkflowHost();
  await registerFolder(host.records.codebases, project, 'portable');
  const user = await host.records.users.findOrCreateUserByPlatformIdentity('cli', 'operator');
  if (!user) throw new Error('Expected test identity');
  const triggers = join(root, 'home', 'triggers');
  await mkdir(triggers, { recursive: true });
  const triggerFile = (sourceInstanceId: string, bindingId: string, hostId: string) =>
    JSON.stringify({
      version: 1,
      sourceInstanceId,
      binding: {
        bindingId,
        bindingRevision: null,
        hostId,
        runAsUserId: user.id,
        resource: 'portable',
        capacity: 1,
        overlap: 'skip',
        launch: {
          cwd: project,
          workflowName: 'portable',
          inputs: {},
          isolation: { kind: 'in-place' },
        },
      },
    });
  const config = join(triggers, 'timer.json');
  await writeFile(config, triggerFile('timer', 'fired', 'host'));
  return { host, project, config, triggerFile };
}

test('a fire under the hold is listed as held and starts exactly once after the withdrawal', async () => {
  const { host, project, config, triggerFile } = await firedProject();
  // The withdrawal drains the hosts this install covers, and not one named only by a config
  // kept elsewhere.
  const elsewhere = join(root, 'elsewhere.json');
  await writeFile(elsewhere, triggerFile('elsewhere', 'fired-elsewhere', 'other-host'));
  const dispatched: string[] = [];
  const dispatch = async (requestId: string): Promise<null> => {
    dispatched.push(requestId);
    return null;
  };

  const set = await holdOp(host, 'holdSet', { install: true, as: 'operator' });
  expect(set.status).toBe(0);
  const hold = (set.json as { hold: { setBy: string; setAt: string } }).hold;
  expect(hold.setBy).toBe('operator');

  const [fired] = await jsonLines(() =>
    triggerCommand(host, 'fire', [], { binding: config }, { dispatch })
  );
  expect(fired).toMatchObject({
    holds: [hold],
    bindings: [{ status: 'pending', disposition: null }],
  });
  const receiptId = (fired as { id: string }).id;
  const [firedElsewhere] = await jsonLines(() =>
    triggerCommand(host, 'fire', [], { binding: elsewhere }, { dispatch })
  );
  const elsewhereId = (firedElsewhere as { id: string }).id;
  expect(dispatched).toEqual([]);

  // Newest receipt first.
  const [listed] = await jsonLines(() => triggerCommand(host, 'list', [], {}, { dispatch }));
  expect(listed).toEqual([
    expect.objectContaining({ id: elsewhereId, holds: [hold] }),
    expect.objectContaining({ id: receiptId, holds: [hold] }),
  ]);
  const [status] = await jsonLines(() =>
    workflowStatusCommand(host, project, { json: true, all: true })
  );
  expect(status).toMatchObject({
    holds: { holds: [hold], allows: [] },
    heldStarts: [
      { kind: 'trigger', receiptId, bindingId: 'fired', workflow: 'portable' },
      { kind: 'trigger', receiptId: elsewhereId, bindingId: 'fired-elsewhere' },
    ],
  });

  const [heldDrain] = await jsonLines(() =>
    triggerCommand(host, 'drain', [], { host: 'host' }, { dispatch })
  );
  expect(heldDrain).toEqual({
    hostId: 'host',
    drained: true,
    holds: [hold],
    startedRuns: [],
    refusedStarts: [],
    retryingStarts: [],
  });
  expect(dispatched).toEqual([]);

  const withdrawn = await holdOp(host, 'holdWithdraw', { install: true });
  expect(withdrawn.status).toBe(0);
  // Both starts wait once the hold is gone; the withdrawal drains only this install's host, so
  // it admits the first, exactly once.
  expect(withdrawn.json).toEqual({
    ok: true,
    withdrawn: 'hold',
    hold,
    // Set as `operator`; this withdrawal declares no name, so it records `cli`.
    setByOther: true,
    allows: [],
    stillHeld: [],
    waitingHosts: ['host', 'other-host'],
    drainedHosts: ['host'],
    refusedStarts: [],
    retryingStarts: [],
    failures: [],
    undrainedHosts: ['other-host'],
  });
  const admitted = (await host.deps.store.getStartReceipt(receiptId))?.bindings[0]?.disposition;
  if (admitted?.status !== 'admitted')
    throw new Error('Expected the withdrawal to admit the held start');
  expect(dispatched).toEqual([]);
  expect(queuedStarts()).toEqual([{ requestId: admitted.requestId, hostId: 'host' }]);
  const [after] = await jsonLines(() => triggerCommand(host, 'list', [], {}, { dispatch }));
  expect(after).toEqual([
    expect.objectContaining({ id: elsewhereId, holds: [] }),
    expect.objectContaining({ id: receiptId, holds: [] }),
  ]);
  // Another machine's start stays for that machine's drain.
  expect((await host.deps.store.getStartReceipt(elsewhereId))?.bindings[0]?.status).toBe('pending');
  // A later drain of the host starts nothing twice.
  await jsonLines(() => triggerCommand(host, 'drain', [], { host: 'host' }, { dispatch }));
  expect(dispatched).toEqual([]);
  expect(queuedStarts()).toHaveLength(1);
});

test('the oldest held hand start is listed behind more newer pending runs than one read returns', async () => {
  const host = createSqlWorkflowHost();
  const store = host.deps.store;
  const hand = await store.createWorkflowRun({ workflow_name: 'oldest', user_message: '' });
  await getDatabase().query(
    "UPDATE remote_agent_workflow_runs SET started_at = datetime('now', '-1 hour') WHERE id = $1",
    [hand.id]
  );
  const parent = await store.createWorkflowRun({ workflow_name: 'parent', user_message: '' });
  await store.claimPendingWorkflowRun(parent.id);
  for (let index = 0; index < 400; index++)
    await store.createWorkflowRun({
      workflow_name: 'child',
      user_message: '',
      parent_run_id: parent.id,
    });
  const { hold } = await store.setHold({
    target: { scope: 'install' },
    setBy: 'operator',
    reason: null,
  });

  expect(await readHeldStarts(host, undefined)).toEqual({
    holds: { holds: [hold], allows: [] },
    heldStarts: [{ kind: 'run', runId: hand.id, workflow: 'oldest', holds: [hold] }],
    degraded: [],
  });
  // What `archon update` waits on: the running parent and its pending children, read past
  // one page, and not the hand start the hold keeps.
  const { live } = await listLiveRuns(host);
  expect(live).toHaveLength(401);
  expect(live).toContain(parent.id);
  expect(live).not.toContain(hand.id);
});

test('a run this version cannot read hides no other run of workflow status, and keeps the install live', async () => {
  const host = createSqlWorkflowHost();
  const { store } = host.deps;
  const started = async (workflow_name: string): Promise<string> => {
    const run = await store.createWorkflowRun({ workflow_name, user_message: '' });
    await store.claimPendingWorkflowRun(run.id);
    return run.id;
  };
  const active = await started('active');
  const unknown = await started('unknown-status');
  const damaged = await started('damaged');
  const db = getDatabase();
  await db.query('PRAGMA ignore_check_constraints = 1');
  await db.query("UPDATE remote_agent_workflow_runs SET status = 'archiving' WHERE id = $1", [
    unknown,
  ]);
  await db.query("UPDATE remote_agent_workflow_runs SET started_at = 'broken' WHERE id = $1", [
    damaged,
  ]);
  const text = async (): Promise<string> => {
    const log = spyOn(console, 'log').mockImplementation(() => undefined);
    try {
      await workflowStatusCommand(host, root, { all: true });
      return log.mock.calls.flat().join('\n');
    } finally {
      log.mockRestore();
    }
  };
  const listsTheOthers = async (degraded: string[]): Promise<void> => {
    const [status] = await jsonLines(() =>
      workflowStatusCommand(host, root, { json: true, all: true })
    );
    expect(status).toMatchObject({
      runs: [{ id: active }],
      degraded: degraded.map(runId => ({ runId })),
    });
    const printed = await text();
    expect(printed).toContain(`ID:     ${active}`);
    expect(printed).toEndWith(`Could not be read: ${degraded.join(', ')}`);
  };
  await listsTheOthers([damaged]);

  // With a hold the pending runs are read too, and one of them may be a start it keeps.
  const hand = await store.createWorkflowRun({ workflow_name: 'hand', user_message: '' });
  await db.query("UPDATE remote_agent_workflow_runs SET started_at = 'broken' WHERE id = $1", [
    hand.id,
  ]);
  await store.setHold({ target: { scope: 'install' }, setBy: 'operator', reason: null });
  await listsTheOthers([damaged, hand.id]);

  // `archon update`, restore and compact must not call an install quiet that they cannot read.
  await expect(listLiveRuns(host)).rejects.toThrow('archiving');
});

test('a project hold outlives the install withdrawal, which names it as what still keeps the start', async () => {
  const project = join(await realpath(root), 'archon');
  await mkdir(project, { recursive: true });
  const host = createSqlWorkflowHost();
  await registerFolder(host.records.codebases, project, 'archon');
  const hold = async (
    name: Parameters<typeof holdOp>[1],
    flags: { project?: string; item?: string; install?: true; reason?: string } = {}
  ) => (await holdOp(host, name, flags)).json;

  const install = (await hold('holdSet', { install: true, reason: 'update' })) as {
    hold: { id: string };
  };
  const onProject = (await hold('holdSet', { project: 'archon' })) as {
    hold: { id: string; target: { scope: string; projectKey: string } };
  };
  expect(onProject.hold.target.scope).toBe('project');
  const receiptId = crypto.randomUUID();
  await host.deps.store.acceptStartReceipt({
    receipt: {
      id: receiptId,
      sourceInstanceId: 'held',
      deliveryId: null,
      contentDigest: receiptId,
      receivedAt: new Date().toISOString(),
      occurredAt: null,
      sourceActor: null,
      itemKey: 'issue-1',
    },
    outcome: 'matched',
    bindings: [
      {
        bindingId: 'stage',
        bindingRevision: null,
        hostId: 'host',
        runAsUserId: 'operator',
        resource: 'pool',
        capacity: 1,
        overlap: 'queue',
        launch: {
          cwd: project,
          workflowName: 'stage',
          inputs: {},
          isolation: { kind: 'in-place' },
        },
      },
    ],
  });

  const withdrawn = await hold('holdWithdraw', { install: true });
  expect(withdrawn).toMatchObject({
    withdrawn: 'hold',
    hold: { id: install.hold.id },
    stillHeld: [{ kind: 'trigger', receiptId, holds: [onProject.hold] }],
    waitingHosts: [],
  });

  // An item allowed through the project hold cannot be held too until the allow is withdrawn.
  expect(await hold('holdAllow', { project: 'archon', item: 'issue-1' })).toMatchObject({
    allows: [{ excepts: onProject.hold }],
    alreadySet: false,
    stillHeld: [],
    waitingHosts: ['host'],
  });
  expect(await hold('holdSet', { project: 'archon', item: 'issue-1' })).toMatchObject({
    ok: false,
    refusal: { code: 'allowed' },
  });
  expect(await hold('holdList')).toMatchObject({
    holds: [onProject.hold],
    allows: [{ target: { scope: 'item', item: { key: 'issue-1' } } }],
  });
  // The project is held itself, so it is not allowed through anything.
  expect(await hold('holdAllow', { project: 'archon' })).toMatchObject({
    ok: false,
    refusal: { code: 'held' },
  });
});

test.each([
  ['a person’s hold', {}],
  ['a condition', { 'until-item': 'WO-2' }],
])(
  'a fire on an item %s keeps is not admitted by a drain, and starts once after the withdrawal',
  async (_, until) => {
    const { host, config } = await firedProject();
    const site = await projectRefOf(host.records.codebases, 'portable');
    if (site.kind !== 'found') throw new Error('Expected the project registered');
    await host.deps.store.recordItemTitle({
      projectKey: site.project.key,
      key: 'WO-2',
      title: 'Awaited',
    });
    const dispatched: string[] = [];
    const dispatch = async (requestId: string): Promise<null> => {
      dispatched.push(requestId);
      return null;
    };
    const onItem = { project: 'portable', item: 'WO-1' };
    const set = await holdOp(host, 'holdSet', { ...onItem, ...until });
    expect(set.status).toBe(0);
    const { setId } = (set.json as { hold: { setId: string } }).hold;
    const [fired] = await jsonLines(() =>
      triggerCommand(host, 'fire', [], { binding: config, item: 'WO-1' }, { dispatch })
    );
    const receiptId = (fired as { id: string }).id;

    // The host's own drain reads the hold before preparing, and leaves the start unclaimed.
    const claim = spyOn(host.deps.store, 'claimStartBindingPreparation');
    await jsonLines(() => triggerCommand(host, 'drain', [], { host: 'host' }, { dispatch }));
    expect(claim).not.toHaveBeenCalled();
    claim.mockRestore();
    expect(dispatched).toEqual([]);
    expect((await host.deps.store.getStartReceipt(receiptId))?.bindings[0]?.status).toBe('pending');

    expect((await holdOp(host, 'holdWithdraw', { ...onItem, 'set-id': setId })).status).toBe(0);
    const admitted = (await host.deps.store.getStartReceipt(receiptId))?.bindings[0]?.disposition;
    if (admitted?.status !== 'admitted')
      throw new Error('Expected the withdrawal to admit the start');
    expect(dispatched).toEqual([]);
    expect(queuedStarts().map(start => start.requestId)).toEqual([admitted.requestId]);
  }
);

test('an item hold set while a start is prepared refuses it at admission, under the lock', async () => {
  const { host, config } = await firedProject();
  const dispatched: string[] = [];
  const dispatch = async (requestId: string): Promise<null> => {
    dispatched.push(requestId);
    return null;
  };
  const onItem = { project: 'portable', item: 'WO-1' };
  // The hold arrives after the host's advisory read and its preparation, just before the
  // locked decision that completes the binding.
  const complete = host.deps.store.completeStartBindingPreparation.bind(host.deps.store);
  const completing = spyOn(host.deps.store, 'completeStartBindingPreparation').mockImplementation(
    async input => {
      const deps = {
        userOf: async () => null,
        holds: {
          store: host.deps.store,
          codebases: host.records.codebases,
          readPullRequest: async (): Promise<never> => {
            throw new Error('not read');
          },
        },
        drainQueuedStarts: async () => ({
          hostIds: [],
          refusedStarts: [],
          retryingStarts: [],
          failures: [],
        }),
      };
      const set = await invokeOperation(
        holdOperationEntries.holdSet,
        deps,
        onItem,
        { kind: 'operator' },
        'cli'
      );
      if (!set.ok) throw new Error(`the item hold was refused: ${set.refusal.code}`);
      return complete(input);
    }
  );
  const [fired] = await jsonLines(() =>
    triggerCommand(host, 'fire', [], { binding: config, item: 'WO-1' }, { dispatch })
  );
  completing.mockRestore();
  const receiptId = (fired as { id: string }).id;
  expect(dispatched).toEqual([]);
  expect((await host.deps.store.getStartReceipt(receiptId))?.bindings[0]?.status).toBe('pending');

  expect((await holdOp(host, 'holdWithdraw', onItem)).status).toBe(0);
  const admitted = (await host.deps.store.getStartReceipt(receiptId))?.bindings[0]?.disposition;
  if (admitted?.status !== 'admitted')
    throw new Error('Expected the withdrawal to admit the start');
  expect(dispatched).toEqual([]);
  expect(queuedStarts().map(start => start.requestId)).toEqual([admitted.requestId]);
});

test('a withdrawal whose start fails still withdraws, exits 0, and reports a failure, not a drain', async () => {
  const { host, config } = await firedProject();
  const noDispatch = async (): Promise<null> => null;
  expect((await holdOp(host, 'holdSet', { install: true })).status).toBe(0);
  await jsonLines(() =>
    triggerCommand(host, 'fire', [], { binding: config }, { dispatch: noDispatch })
  );

  failNextHandOff(new Error('the executor did not start'));
  const withdrawn = await holdOp(host, 'holdWithdraw', { install: true });
  expect(withdrawn.status).toBe(0);
  expect(withdrawn.json).toMatchObject({
    ok: true,
    withdrawn: 'hold',
    waitingHosts: ['host'],
    drainedHosts: [],
    failures: [{ hostId: 'host', error: expect.stringContaining('the executor did not start') }],
    // The failed host is covered by its retry advice, not undrained.
    undrainedHosts: [],
  });
  expect((await host.deps.store.listHolds()).holds).toEqual([]);
});

test('a withdrawal names each start its drain refused with its retry, and no drain, which could not start it', async () => {
  const { host, project, config } = await firedProject();
  const noDispatch = async (): Promise<null> => null;
  expect((await holdOp(host, 'holdSet', { install: true })).status).toBe(0);
  const receipts: string[] = [];
  for (const item of ['WO-1', 'WO-2']) {
    const [fired] = await jsonLines(() =>
      triggerCommand(host, 'fire', [], { binding: config, item }, { dispatch: noDispatch })
    );
    receipts.push((fired as { id: string }).id);
  }
  const file = join(project, '.archon/workflows/portable.yaml');
  await writeFile(file, (await readFile(file, 'utf8')).replace('name: portable', 'name: renamed'));

  const withdrawn = await holdOp(host, 'holdWithdraw', { install: true });
  expect(withdrawn.status).toBe(0);
  const result = withdrawn.json as ResultOf<typeof holdOperationEntries.holdWithdraw>;
  expect(result).toMatchObject({
    withdrawn: 'hold',
    drainedHosts: ['host'],
    failures: [],
    undrainedHosts: [],
  });
  expect(result.refusedStarts.map(start => [start.receiptId, start.bindingId])).toEqual(
    receipts.map(id => [id, 'fired'])
  );
  const text = await HOLD_OPERATION_TEXT.holdWithdraw.text(result, operationTextStore());
  for (const { startId } of result.refusedStarts)
    expect(text).toContain(`archon start retry --start ${startId ?? ''}`);
  expect(text).toContain("workflow 'portable' is not in this project");
  expect(text).not.toContain('trigger drain');
  expect(text).not.toContain('..');
  // Attention does not list the host as one another drain could help either.
  expect(await host.deps.store.listFailedHostDrains()).toEqual([]);
});

test('a hold a crashed home restore left is withdrawn by the same unnamed CLI operator as their own', async () => {
  const host = createSqlWorkflowHost();
  expect((await host.deps.store.listHolds()).holds).toEqual([]);
  // A restore that dies after it claims the home, before the swap, leaves exactly this hold.
  const claimed = await claimQuietHome('restore', {
    now: () => new Date(),
    actor: { kind: 'operator' },
    via: 'cli',
    reason: 'archon home restore',
    hasStore: true,
  });
  expect(claimed).toMatchObject({ ok: true });
  // The name `archon hold set --install` records for the same operator.
  expect((await host.deps.store.listHolds()).holds).toEqual([
    expect.objectContaining({ setBy: 'cli' }),
  ]);

  const withdrawn = await holdOp(host, 'holdWithdraw', { install: true });
  expect(withdrawn.status).toBe(0);
  expect(withdrawn.json).toMatchObject({ ok: true, withdrawn: 'hold', setByOther: false });
});

test('archon hold runs each operation from its argv', async () => {
  const project = join(await realpath(root), 'archon');
  await mkdir(project, { recursive: true });
  await registerFolder(createSqlWorkflowHost().records.codebases, project, 'archon');
  const archon = async (...argv: string[]) => {
    const { status, stdout } = await captureCli(['hold', ...argv, '--json']);
    return { status, json: JSON.parse(stdout) as unknown };
  };

  // The whole install is named, never the default of a missing --project.
  expect(await archon('set')).toMatchObject({
    status: 1,
    json: { ok: false, error: expect.stringContaining('install') },
  });
  expect((await createSqlWorkflowHost().deps.store.listHolds()).holds).toEqual([]);
  expect(await archon('set', '--install')).toMatchObject({
    status: 0,
    json: { ok: true, hold: { target: { scope: 'install' } } },
  });
  // A project allowed through the install hold.
  expect(await archon('allow', '--project', 'archon')).toMatchObject({
    status: 0,
    json: { ok: true, allows: [{ target: { scope: 'project' }, excepts: { id: 'install' } }] },
  });
  expect(await archon('list')).toMatchObject({
    status: 0,
    json: { ok: true, holds: [{ id: 'install' }], allows: [{ target: { scope: 'project' } }] },
  });
  expect(await archon('withdraw', '--install')).toMatchObject({
    status: 0,
    json: { ok: true, withdrawn: 'hold' },
  });
  expect(await archon('withdraw', '--install')).toMatchObject({
    status: 2,
    json: { ok: false, refusal: { code: 'nothing_to_withdraw' } },
  });
});

test('taking back a hold, a link or a priority has no spelling but withdraw', async () => {
  for (const argv of [
    ['hold', 'lift'],
    ['link', 'end', '--link', 'x'],
    ['item', 'priority-clear', '--project', 'p', '--item', 'i'],
  ]) {
    const { status, stdout } = await captureCli([...argv, '--json']);
    expect(status).toBe(1);
    expect(JSON.parse(stdout)).toMatchObject({
      ok: false,
      error: expect.stringContaining('withdraw'),
    });
  }
});

test('workflow status text names the project allowed through an install hold', async () => {
  const { host, project } = await firedProject();
  const log = spyOn(console, 'log').mockImplementation(() => undefined);
  const printed = () => log.mock.calls.map(call => call.map(String).join(' ')).join('\n');
  try {
    const set = await holdOp(host, 'holdSet', { install: true });
    expect(set.status).toBe(0);

    // With the install hold alone the text names the hold and prints no allow.
    log.mockClear();
    await workflowStatusCommand(host, project, { all: true });
    expect(printed()).toContain('Holds: the hold on the install');
    expect(printed()).not.toContain('Allowed:');

    const allow = await holdOp(host, 'holdAllow', { project: 'portable' });
    expect(allow.status).toBe(0);

    log.mockClear();
    await workflowStatusCommand(host, project, { all: true });
    expect(printed()).toContain('Holds: the hold on the install');
    expect(printed()).toContain('Allowed: project portable through the hold on the install');
  } finally {
    log.mockRestore();
  }
});
