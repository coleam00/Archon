// @archon-test-isolated
/**
 * A run's end admits the work its slot held back, a wake pass admits a start an earlier one
 * left on an event binding's host and names what the runs it resumed started, a start limit ends a loop of run-ended
 * starts, and `trigger check` reports the bindings that cannot work: real SQLite, every
 * command and every start it hands off run in this process.
 */
import { describe, expect, test } from 'bun:test';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { trackTempRoots } from '@archon/paths/test-utils';
import { undrainedStartRef, unreadableStartRef } from '@archon/workflows/attention-item-refs';
import { itemReadSchema } from '@archon/workflows/item-read';
import { route } from '../test-support/cli-route';
import { queuedStarts } from '../test-support/in-process-executor';
import {
  completedRuns,
  type Fixture,
  HOST,
  makeFixture,
  PROJECT,
  RUN_ENDED,
  runOf,
} from '../test-support/run-ended-fixture';
import { writeArchonDb } from '../test-support/archon-db';
import { acceptance } from '../test-support/trigger-store-fixture';
import { writeEventFiles } from '@archon/core/workflows/event-files.test-fixture';
import { createSqlWorkflowHost } from '@archon/core/workflows/sql-host';
import type { ResourceStartBindingIntent } from '@archon/workflows/schemas/resource-start';

const track = trackTempRoots();

/** The items of `kind` `workflow attention` lists, across the install or in `scope`'s flags. */
async function listed(
  fixture: Fixture,
  kind: string,
  env: Record<string, string> = {},
  scope: string[] = ['--all']
): Promise<Record<string, unknown>[]> {
  const { items } = JSON.parse(
    await fixture.cli(route.attention, ['workflow', 'attention', ...scope, '--json'], env)
  ) as { items: { kind: string }[] };
  return items.filter(item => item.kind === kind);
}

/**
 * Start the `held` workflow, by hand unless `args` fire a binding of it, with `env` added;
 * it holds the pool slot until `release` is written.
 * Resolves once it holds it, with the exit codes of its executor and of every start handed
 * off after it, in order, once they have all run.
 */
async function startHeld(
  fixture: Fixture,
  args: string[] = runOf('held'),
  env: Record<string, string> = {}
): Promise<{ ended: Promise<number[]> }> {
  await fixture.cli(args[0] === 'trigger' ? route.trigger : route.run, args, env);
  const ended = fixture.settleOutputs(env).then(ran => ran.map(({ exitCode }) => exitCode));
  const started = join(fixture.projectRoot, 'held-started');
  for (let waited = 0; waited < 30_000 && !existsSync(started); waited += 25) await Bun.sleep(25);
  expect(existsSync(started)).toBe(true);
  return { ended };
}

describe('a run end on a trigger host', () => {
  // Every CLI run end drains the install's trigger host, the one a hand start records on, so
  // a hand start queued behind a trigger start's run is admitted when that run ends, ahead
  // of a newer trigger start on the resource.
  test.each([
    ['the trigger host file', {}],
    ['ARCHON_TRIGGER_HOST', { ARCHON_TRIGGER_HOST: 'override-host' }],
  ])(
    'a hand start queued behind a trigger run is admitted when it ends, on %s',
    async (_label, env: Record<string, string>) => {
      const fixture = await makeFixture(track, 'hand-queued');
      const starts = () =>
        fixture.rows<{ status: string }>(
          "SELECT status FROM remote_agent_resource_start_requests WHERE resource_key = 'pool' ORDER BY queue_position"
        );
      const held = fixture.fireConfig('held', 'held', 'pool', 1, HOST, true);
      const ended = await startHeld(fixture, ['trigger', 'fire', '--binding', held], env);
      try {
        expect(await fixture.during(route.run, [...runOf('quick'), '--no-follow'])).toBe(0);
        expect(starts()).toEqual([{ status: 'admitted' }, { status: 'queued' }]);
        // It waits for its slot on a host this install drains: nothing for attention.
        expect(await listed(fixture, 'undrained_start', env)).toEqual([]);
      } finally {
        writeFileSync(join(fixture.projectRoot, 'release'), '');
      }
      expect(await ended.ended).toEqual([0, 0]);
      expect(starts()).toEqual([{ status: 'admitted' }, { status: 'admitted' }]);

      // A newer start on the resource is admitted after it, not ahead of it.
      const quick = fixture.fireConfig('quick', 'quick', 'pool', 1, HOST, true);
      await fixture.cli(route.trigger, ['trigger', 'fire', '--binding', quick], env);
      await fixture.settle(env);
      expect(starts()).toEqual(Array(3).fill({ status: 'admitted' }));
      expect(readFileSync(join(fixture.projectRoot, 'quick-ran'), 'utf8')).toBe('ran\nran\n');
    }
  );

  test('a hand-started run admits, when it ends, a start queued behind it on a host this install names', async () => {
    const fixture = await makeFixture(track, 'hand-frees');
    const held = await startHeld(fixture);
    const queued = () =>
      fixture.rows<{ status: string }>(
        `SELECT status FROM remote_agent_resource_start_requests WHERE host_id = '${HOST}'`
      );
    try {
      const config = fixture.fireConfig('quick', 'quick', 'pool', 1, HOST, true);
      expect(await fixture.during(route.trigger, ['trigger', 'fire', '--binding', config])).toBe(0);
      expect(queued()).toEqual([{ status: 'queued' }]);
      expect(queuedStarts()).toEqual([]);
    } finally {
      writeFileSync(join(fixture.projectRoot, 'release'), '');
    }
    // The hand run's executor serves another host; its end still drains this one, and hands
    // the start it admits to an executor: the held run's, then the quick one's.
    expect(await held.ended).toEqual([0, 0]);
    expect(queued()).toEqual([{ status: 'admitted' }]);
    expect(readFileSync(join(fixture.projectRoot, 'quick-ran'), 'utf8')).toBe('ran\n');
  });

  test('a run end whose drain fails on an unreadable start lists one item until a later drain admits the start', async () => {
    const fixture = await makeFixture(track, 'drain-fails');
    const held = await startHeld(fixture);
    const requests = () =>
      fixture.rows<{ id: string; status: string; launch: string }>(
        `SELECT id, status, launch FROM remote_agent_resource_start_requests WHERE host_id = '${HOST}'`
      );
    const setLaunch = (id: string, launch: string): void => {
      writeArchonDb(fixture.archonHome, database =>
        database.run('UPDATE remote_agent_resource_start_requests SET launch = ? WHERE id = ?', [
          launch,
          id,
        ])
      );
    };
    let queued: { id: string; launch: string } | undefined;
    try {
      const config = fixture.fireConfig('quick', 'quick', 'pool', 1, HOST, true);
      expect(await fixture.during(route.trigger, ['trigger', 'fire', '--binding', config])).toBe(0);
      [queued] = requests();
      expect(queued).toMatchObject({ status: 'queued' });
      // Its launch no longer reads, so the drain the held run's end runs fails.
      if (queued) setLaunch(queued.id, '{');
    } finally {
      writeFileSync(join(fixture.projectRoot, 'release'), '');
    }
    expect(await held.ended).toEqual([0]);
    if (queued === undefined) throw new Error('nothing was queued');
    // The failed drain marks nothing: the start waits, queued, for the next drain.
    expect(requests()).toEqual([expect.objectContaining({ id: queued.id, status: 'queued' })]);
    const drainWith = `archon trigger drain --host ${HOST}`;
    const withdraw = `withdraw it: archon start withdraw --start ${queued.id}`;
    // One fault, one item: the unreadable start carries its host's failed drain, so the host
    // lists no drain_failed of its own.
    expect(await listed(fixture, 'drain_failed')).toEqual([]);
    const unreadable = [
      expect.objectContaining({
        ref: unreadableStartRef(queued.id),
        drainFailed: {
          cause: expect.stringContaining(withdraw),
          failedAt: expect.any(String),
        },
      }),
    ];
    expect(await listed(fixture, 'unreadable_start')).toEqual(unreadable);
    // It stands for the host's failure, which is the install's, so a project's list shows it too.
    expect(await listed(fixture, 'unreadable_start', {}, ['--project', PROJECT])).toEqual(
      unreadable
    );
    // Its text names the recorded cause, the withdrawal and the drain to run after.
    const scoped = await fixture.cli(route.attention, [
      'workflow',
      'attention',
      '--project',
      PROJECT,
    ]);
    expect(scoped).toContain(`Queued request '${queued.id}' is invalid`);
    expect(scoped).toContain(withdraw);
    expect(scoped).toContain(drainWith);
    // The operator's own retry fails the same way and prints the cause it recorded.
    const retried = await fixture.attempt(route.trigger, ['trigger', 'drain', '--host', HOST]);
    expect(retried.exitCode).not.toBe(0);
    expect(retried.stderr).toContain(`The drain of host ${HOST} failed:`);
    expect(retried.stderr).toContain(`Queued request '${queued.id}' is invalid`);
    expect(retried.stderr).toContain(withdraw);

    // Once its launch reads again, the drain attention names admits it and the item closes.
    setLaunch(queued.id, queued.launch);
    await fixture.cli(route.trigger, ['trigger', 'drain', '--host', HOST]);
    await fixture.settle();
    expect(requests()).toEqual([expect.objectContaining({ status: 'admitted' })]);
    expect(readFileSync(join(fixture.projectRoot, 'quick-ran'), 'utf8')).toBe('ran\n');
    expect(await listed(fixture, 'drain_failed')).toEqual([]);
    expect(await listed(fixture, 'unreadable_start')).toEqual([]);
  });

  test('a hand start takes a free slot even when another host has a start queued on it', async () => {
    const fixture = await makeFixture(track, 'free-slot');
    // The end of the held run drains the host this file names, never one known only from
    // the store.
    fixture.bind('build-after-plan', RUN_ENDED);
    const held = await startHeld(fixture);
    const queued = () =>
      fixture.rows<{ status: string }>(
        "SELECT status FROM remote_agent_resource_start_requests WHERE host_id = 'other-host'"
      );
    // Released in a finally, so a failed step cannot leave the held run polling forever.
    try {
      // Another host's start queues behind the held run; nothing drains that host.
      const config = fixture.fireConfig('other', 'quick', 'pool', 1, 'other-host');
      expect(await fixture.during(route.trigger, ['trigger', 'fire', '--binding', config])).toBe(0);
      expect(queued()).toEqual([{ status: 'queued' }]);
    } finally {
      writeFileSync(join(fixture.projectRoot, 'release'), '');
    }
    // The held run's end hands nothing off.
    expect(await held.ended).toEqual([0]);

    // The slot is free and nothing runs: the hand start is admitted, not refused as full
    // or left behind the other host's start, which keeps its place.
    const started = await fixture.attempt(route.run, [...runOf('quick'), '--no-queue']);
    expect(started.exitCode, started.stdout + started.stderr).toBe(0);
    await fixture.settle();
    expect(readFileSync(join(fixture.projectRoot, 'quick-ran'), 'utf8')).toBe('ran\n');
    expect(queued()).toEqual([{ status: 'queued' }]);

    // Nothing here drains other-host, so attention lists its start with the drain that admits it.
    const [request] = fixture.rows<{ id: string }>(
      "SELECT id FROM remote_agent_resource_start_requests WHERE host_id = 'other-host'"
    );
    expect(await listed(fixture, 'undrained_start')).toEqual([
      expect.objectContaining({
        start: {
          requestId: request?.id,
          resource: 'pool',
          hostId: 'other-host',
          blockerRunId: expect.any(String),
        },
      }),
    ]);
    const text = await fixture.cli(route.attention, ['workflow', 'attention', '--all']);
    expect(text).toContain('archon trigger drain --host other-host');

    const undrainedRef = undrainedStartRef(request?.id ?? '');
    const openByRef = await fixture.attempt(route.attention, [
      'workflow',
      'attention',
      '--ref',
      undrainedRef,
      '--json',
    ]);
    expect(openByRef.exitCode, openByRef.stderr).toBe(0);
    expect(JSON.parse(openByRef.stdout)).toMatchObject({
      ok: true,
      item: { ref: undrainedRef, kind: 'undrained_start' },
    });

    // ARCHON_TRIGGER_HOST makes other-host this install's own, so a wake pass drains it.
    const pinned = { ARCHON_TRIGGER_HOST: 'other-host' };
    await fixture.cli(route.wake, ['workflow', 'wake'], pinned);
    expect(queued()).toEqual([{ status: 'admitted' }]);
    await fixture.settle(pinned);
    expect(readFileSync(join(fixture.projectRoot, 'quick-ran'), 'utf8')).toBe('ran\nran\n');

    // Once admitted, the same ref says the item is closed rather than unknown.
    const closedByRef = await fixture.attempt(route.attention, [
      'workflow',
      'attention',
      '--ref',
      undrainedRef,
    ]);
    expect(closedByRef.exitCode).not.toBe(0);
    expect(closedByRef.stderr).toContain(`Item '${undrainedRef}' is no longer open.`);
    const closedJson = await fixture.attempt(route.attention, [
      'workflow',
      'attention',
      '--ref',
      undrainedRef,
      '--json',
    ]);
    expect(closedJson.exitCode).not.toBe(0);
    expect(JSON.parse(closedJson.stdout)).toMatchObject({
      ok: false,
      refusal: { code: 'item_closed' },
    });
  });
});

// Sends its item back to itself each time, so only a start limit ends the loop.
const CHECK = `name: check
description: Check the item and send it round again.
mutates_checkout: false
returns: { node: check, outcome: outcome }
nodes:
  - id: check
    bash: |
      echo '{"outcome": "again"}'
    output_format:
      type: object
      properties:
        outcome: { type: string, enum: [again, done] }
      required: [outcome]
`;

test('a wake admits a start left pending on a host only an observing event binding names', async () => {
  const fixture = await makeFixture(track, 'binding-host');
  const module = join(fixture.root, 'plugin.ts');
  writeFileSync(
    module,
    `export default () => ({
      receive: async () => ({ status: 'rejected', reason: 'unauthenticated' }),
      observe: async () => ({ acceptances: [], unserved: [], failed: [] }),
      bindings: [],
    });\n`
  );
  const { binding } = JSON.parse(
    readFileSync(fixture.fireConfig('quick', 'quick', 'pool', 1, 'build-host'), 'utf8')
  ) as { binding: ResourceStartBindingIntent };
  await fixture.outside(async () => {
    await writeEventFiles([
      {
        sourceInstanceId: 'forge',
        module,
        config: {},
        observe: { everySeconds: 600 },
        bindings: [{ binding: { bindingId: 'quick', hostId: 'build-host' } }],
      },
    ]);
    // As a pass that recorded the start and whose drain then failed leaves it.
    const accepted = acceptance(binding, 'met-wait');
    await createSqlWorkflowHost().deps.store.acceptStartReceipt({
      ...accepted,
      receipt: { ...accepted.receipt, itemKey: 'issue-1' },
    });
  });
  const item = () =>
    fixture.cli(route.item, ['item', 'get', '--project', PROJECT, '--item', 'issue-1']);

  const waiting = await item();
  expect(waiting).toContain('waits to be prepared on host build-host');
  expect(waiting).toContain("at the next run end on this install or the wake watcher's next pass");

  const wake = JSON.parse(await fixture.cli(route.wake, ['workflow', 'wake', '--json']));
  const [start, ...others] = queuedStarts();
  expect(start).toEqual({ requestId: expect.any(String), hostId: 'build-host' });
  expect(others).toEqual([]);
  expect(wake).toMatchObject({
    ok: true,
    accepted: 0,
    startedRuns: [{ runId: start?.requestId, hostId: 'build-host' }],
  });
  await fixture.settle();
  completedRuns(fixture, 1);
});

// Pauses at a wait, then holds the pool slot until the test writes `release`.
const WAITS = `name: waits
description: Wait, then hold the pool slot until released.
resource: pool
mutates_checkout: false
returns: { node: report, outcome: outcome }
nodes:
  - id: pause
    wait: { duration_ms: 1500 }
  - id: hold
    depends_on: [pause]
    bash: touch held-started; while [ ! -f release ]; do sleep 0.1; done
  - id: report
    depends_on: [hold]
    bash: |
      echo '{"outcome": "done"}'
    output_format:
      type: object
      properties:
        outcome: { type: string, enum: [done] }
      required: [outcome]
`;

const NEXT = `name: next
description: Follow the run that waited.
mutates_checkout: false
nodes:
  - id: work
    bash: echo next
`;

test('a wake names what a run it resumed started when it ended: the start queued behind it and the one it caused', async () => {
  const fixture = await makeFixture(track, 'wake-run-end');
  const workflows = join(fixture.projectRoot, '.archon', 'workflows');
  writeFileSync(join(workflows, 'waits.yaml'), WAITS);
  // The caused start takes no pool slot, so the end starts it beside the queued one.
  writeFileSync(join(workflows, 'next.yaml'), NEXT);
  fixture.bind(
    'after-waits',
    { runEnded: { workflowName: 'waits', outcome: 'done' } },
    { workflowName: 'next' }
  );
  const config = fixture.fireConfig('quick', 'quick', 'pool', 1, HOST, true);
  await fixture.cli(route.run, [...runOf('waits'), '--item', 'issue-1']);
  await fixture.settle();
  await Bun.sleep(1_500);

  const wake = fixture.cli(route.wake, ['workflow', 'wake', '--json']);
  const started = join(fixture.projectRoot, 'held-started');
  for (let waited = 0; waited < 30_000 && !existsSync(started); waited += 25) await Bun.sleep(25);
  try {
    expect(existsSync(started)).toBe(true);
    expect(await fixture.during(route.trigger, ['trigger', 'fire', '--binding', config])).toBe(0);
    expect(queuedStarts()).toEqual([]);
  } finally {
    writeFileSync(join(fixture.projectRoot, 'release'), '');
  }
  // The fire's own output lands in the wake's; the pass's result is the last line.
  const result = JSON.parse((await wake).trim().split('\n').at(-1) ?? '');
  const handedOff = queuedStarts();
  expect(handedOff).toHaveLength(2);
  expect(result).toMatchObject({
    ok: true,
    accepted: 1,
    outcomes: [{ status: 'completed' }],
    startedRuns: handedOff.map(({ requestId, hostId }) => ({ runId: requestId, hostId })),
  });
  await fixture.settle();
  completedRuns(fixture, 3);
});

describe('a start limit', () => {
  test('a start refused at its limit lists the item in attention, and the item read names the limit by binding', async () => {
    const fixture = await makeFixture(track, 'limit');
    writeFileSync(join(fixture.projectRoot, '.archon', 'workflows', 'check.yaml'), CHECK);
    fixture.bind(
      'check-again',
      { runEnded: { workflowName: 'check', outcome: 'again' } },
      { workflowName: 'check' },
      { limit: { name: 'check-again-limit', starts: 2 } }
    );
    const refusals = () =>
      fixture.rows<{ status: string }>(
        'SELECT preparation_status AS status FROM remote_agent_start_receipt_bindings WHERE refusal IS NOT NULL ORDER BY rowid'
      );
    const stopped = async () =>
      (
        JSON.parse(
          await fixture.cli(route.attention, ['workflow', 'attention', '--all', '--json'])
        ) as {
          items: { kind: string; stoppedIn?: { runId: string }; limit?: unknown }[];
        }
      ).items.filter(item => item.kind === 'stopped');
    const checkByHand = async () => {
      await fixture.cli(route.run, [...runOf('check'), '--item', 'issue-1']);
      await fixture.settle();
    };

    await checkByHand();
    // The hand start and the two starts the limit allows; the third end's start is refused.
    const runs = completedRuns(fixture, 3);
    expect(refusals()).toHaveLength(1);
    expect(await stopped()).toEqual([
      expect.objectContaining({
        stoppedIn: expect.objectContaining({ runId: runs[2]?.id }),
        limit: {
          name: 'check-again-limit',
          starts: 2,
          granted: 0,
          used: 2,
          bindingId: 'check-again',
          workflow: 'check',
          startId: expect.any(String),
          receiptId: expect.any(String),
        },
      }),
    ]);

    // A stage finds the limit of the binding its outcome would start by that binding.
    const read = itemReadSchema.parse(
      JSON.parse(
        await fixture.cli(route.item, [
          'item',
          'get',
          '--project',
          PROJECT,
          '--item',
          'issue-1',
          '--json',
        ])
      )
    );
    const limit = read.startLimits.find(entry =>
      entry.bindings?.some(binding => binding.bindingId === 'check-again')
    );
    expect(limit).toMatchObject({ name: 'check-again-limit', left: 0 });
    expect(limit?.bindings).toEqual([
      {
        bindingId: 'check-again',
        workflow: 'check',
        runEnded: { workflowName: 'check', outcome: 'again' },
      },
    ]);

    // A start by hand moves the item on, which replaces the refused start; its own end is
    // refused again and stops it there.
    await checkByHand();
    expect(refusals()).toEqual([{ status: 'complete' }, { status: 'rejected' }]);
    const next = await stopped();
    expect(next).toHaveLength(1);
    expect(next[0]?.stoppedIn?.runId).not.toBe(runs[2]?.id);
  });

  // A healthy sibling of the same end moves the item past the run whose stop holds the limit;
  // the refusal then shows on the sibling's stop, naming the run that caused it, and the sibling
  // does not close it.
  test('a start refused at its limit shows on the stop of a sibling binding of the same end that moved the item on', async () => {
    const fixture = await makeFixture(track, 'limit-sibling');
    writeFileSync(join(fixture.projectRoot, '.archon', 'workflows', 'check.yaml'), CHECK);
    const again = { runEnded: { workflowName: 'check', outcome: 'again' } };
    fixture.bind(
      'check-again',
      again,
      { workflowName: 'check' },
      { limit: { name: 'check-again-limit', starts: 1 } }
    );
    fixture.bind('quick-after-check', again, { workflowName: 'quick' });
    await fixture.cli(route.run, [...runOf('check'), '--item', 'issue-1']);
    await fixture.settle();
    const checks = fixture
      .rows<{ id: string; workflow_name: string }>(
        "SELECT id, workflow_name FROM remote_agent_workflow_runs WHERE workflow_name = 'check' ORDER BY started_at, rowid"
      )
      .map(run => run.id);
    expect(checks).toHaveLength(2);

    const items = (
      JSON.parse(
        await fixture.cli(route.attention, ['workflow', 'attention', '--all', '--json'])
      ) as { items: { kind: string; stoppedIn?: { workflow: string } }[] }
    ).items.filter(item => item.kind === 'refused_start' || item.kind === 'stopped');
    expect(items).toMatchObject([
      {
        kind: 'stopped',
        stoppedIn: { workflow: 'quick' },
        refusedStarts: [
          {
            bindingId: 'check-again',
            reason: 'start_limit',
            limit: { name: 'check-again-limit', used: 1 },
            causedBy: { runId: checks[1], workflow: 'check' },
          },
        ],
      },
    ]);
  });
});

describe('trigger check', () => {
  test('reports a duplicate stage, a stage bound to itself and a missing launch.cwd', async () => {
    const fixture = await makeFixture(track, 'check');
    fixture.bind('build-after-plan', RUN_ENDED);
    fixture.bind('build-after-plan-copy', RUN_ENDED);
    fixture.bind('plan-again', RUN_ENDED, { workflowName: 'stage-a' });
    const gone = join(fixture.root, 'deleted-checkout');
    fixture.bind('stale', RUN_ENDED, { cwd: gone });
    const linked = { kind: 'part_of', holder: 'to' };
    // A linked binding starts the stage on other items: no duplicate of a same-item one.
    fixture.bind('order-after-plan', { runEnded: { ...RUN_ENDED.runEnded, linked } });
    fixture.bind('order-typo', {
      runEnded: { ...RUN_ENDED.runEnded, outcome: 'plannned', linked },
    });
    fixture.bind('order-missing', {
      runEnded: { ...RUN_ENDED.runEnded, workflowName: 'stage-z', outcome: 'x', linked },
    });
    // Naming the items in the result does not part it from a file over the same link.
    fixture.bind('order-named', {
      runEnded: { ...RUN_ENDED.runEnded, linked: { ...linked, items: '/start' } },
    });

    const checked = await fixture.attempt(route.trigger, ['trigger', 'check']);
    expect(checked.exitCode).not.toBe(0);
    const problems = new Map(
      (
        JSON.parse(checked.stdout) as { runEnded: { file: string; problems: string[] }[] }
      ).runEnded.map(entry => [basename(entry.file, '.json'), entry.problems])
    );
    const duplicate = (other: string): string =>
      `binds the same outcome to the same stage as ${join(fixture.archonHome, 'triggers', `${other}.json`)}: the stage starts once per file on the item`;
    expect(problems.get('build-after-plan')).toEqual([duplicate('build-after-plan-copy')]);
    expect(problems.get('build-after-plan-copy')).toEqual([duplicate('build-after-plan')]);
    expect(problems.get('plan-again')).toEqual([
      "binding starts 'stage-a', the workflow whose end fires it: each run that completes with 'planned' starts another on the same item",
    ]);
    expect(problems.get('order-after-plan')).toEqual([duplicate('order-named')]);
    expect(problems.get('order-named')).toEqual([duplicate('order-after-plan')]);
    expect(problems.get('order-typo')).toEqual([
      "outcome 'plannned' is not one 'stage-a' completes with ('planned', 'blocked')",
    ]);
    expect(problems.get('order-missing')).toEqual(["workflow 'stage-z' is not in this project"]);
    expect(problems.get('stale')).toEqual([
      `binding.launch.cwd '${gone}' does not exist, so this binding never starts; fix the path or remove the file`,
    ]);
  });
});
