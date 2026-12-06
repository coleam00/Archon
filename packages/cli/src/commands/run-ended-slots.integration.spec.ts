// @archon-test-isolated
/**
 * A run's end admits the work its slot held back, a start limit ends a loop of run-ended
 * starts, and `trigger check` reports the bindings that cannot work: real SQLite, every
 * command and every start it hands off run in this process.
 */
import { describe, expect, test } from 'bun:test';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { trackTempRoots } from '@archon/paths/test-utils';
import { itemReadSchema } from '@archon/workflows/item-read';
import { route } from '../test-support/cli-route';
import { queuedStarts } from '../test-support/in-process-executor';
import {
  completedRuns,
  type Fixture,
  HOST,
  makeFixture,
  RUN_ENDED,
} from '../test-support/run-ended-fixture';

const track = trackTempRoots();

/**
 * Start the `held` workflow by hand; it holds the pool slot until `release` is written.
 * Resolves once it holds it, with the run's own completion.
 */
async function startHeld(fixture: Fixture): Promise<{ ended: Promise<{ exitCode: number }> }> {
  const ended = fixture.attempt(route.run, ['workflow', 'run', 'held', '--no-worktree']);
  const started = join(fixture.projectRoot, 'held-started');
  for (let waited = 0; waited < 30_000 && !existsSync(started); waited += 25) await Bun.sleep(25);
  expect(existsSync(started)).toBe(true);
  return { ended };
}

describe('a run end on a trigger host', () => {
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
    expect((await held.ended).exitCode).toBe(0);
    // The hand run's process serves no host of its own; its end still drains this one.
    expect(queued()).toEqual([{ status: 'admitted' }]);
    expect(queuedStarts()).toEqual([{ requestId: expect.any(String), hostId: HOST }]);
    await fixture.settle();
    expect(readFileSync(join(fixture.projectRoot, 'quick-ran'), 'utf8')).toBe('ran\n');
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
    expect((await held.ended).exitCode).toBe(0);
    expect(queuedStarts()).toEqual([]);

    // The slot is free and nothing runs: the hand start is admitted, not refused as full
    // or left behind the other host's start, which keeps its place.
    const started = await fixture.attempt(route.run, [
      ...['workflow', 'run', 'quick', '--no-worktree', '--no-wait'],
    ]);
    expect(started.exitCode, started.stdout + started.stderr).toBe(0);
    expect(readFileSync(join(fixture.projectRoot, 'quick-ran'), 'utf8')).toBe('ran\n');
    expect(queued()).toEqual([{ status: 'queued' }]);

    // A wake pass does not take a host from ARCHON_TRIGGER_HOST either: no trigger file
    // here names other-host, so its start stays queued for that host's own drain.
    await fixture.cli(route.wake, ['workflow', 'wake'], { ARCHON_TRIGGER_HOST: 'other-host' });
    expect(queued()).toEqual([{ status: 'queued' }]);
    expect(queuedStarts()).toEqual([]);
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
        "SELECT preparation_status AS status FROM remote_agent_start_receipt_bindings WHERE preparation_status = 'rejected'"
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
      await fixture.cli(route.run, [
        ...['workflow', 'run', 'check', '--no-worktree', '--item', 'issue-1'],
      ]);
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
        },
      }),
    ]);

    // A stage finds the limit of the binding its outcome would start by that binding.
    const read = itemReadSchema.parse(
      JSON.parse(await fixture.cli(route.runs, ['workflow', 'runs', '--item', 'issue-1', '--json']))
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

    // A start by hand moves the item on; its own end is refused again and stops it there.
    await checkByHand();
    expect(refusals()).toHaveLength(2);
    const next = await stopped();
    expect(next).toHaveLength(1);
    expect(next[0]?.stoppedIn?.runId).not.toBe(runs[2]?.id);
  });
});

const BUILD = `name: build
description: Build the item and hand it to check.
returns: { node: build, outcome: outcome }
nodes:
  - id: build
    bash: |
      echo '{"outcome": "built"}'
    output_format:
      type: object
      properties:
        outcome: { type: string, enum: [built] }
      required: [outcome]
`;

// Ends with no outcome, so nothing starts after it.
const ESCALATE = `name: escalate
description: Ask what to do with an item that ran out of rounds.
nodes:
  - id: escalate
    bash: echo escalated
`;

describe('a start limit with an at-limit stage', () => {
  test('the return past the limit starts the at-limit stage on the item once, and the item read says why', async () => {
    const fixture = await makeFixture(track, 'at-limit');
    const workflows = join(fixture.projectRoot, '.archon', 'workflows');
    writeFileSync(join(workflows, 'build.yaml'), BUILD);
    writeFileSync(join(workflows, 'check.yaml'), CHECK);
    writeFileSync(join(workflows, 'escalate.yaml'), ESCALATE);
    fixture.bind(
      'check-after-build',
      { runEnded: { workflowName: 'build', outcome: 'built' } },
      { workflowName: 'check' }
    );
    fixture.bind(
      'build-again',
      { runEnded: { workflowName: 'check', outcome: 'again' } },
      { workflowName: 'build' },
      { limit: { name: 'build-again-limit', starts: 2, atLimit: 'escalate' } }
    );

    await fixture.cli(route.run, [
      ...['workflow', 'run', 'build', '--no-worktree', '--item', 'issue-1'],
    ]);
    await fixture.settle();

    // The hand build and two returns; the third return is refused and escalate runs once.
    const count = (name: string) =>
      completedRuns(fixture, 7).filter(run => run.workflow_name === name).length;
    expect([count('build'), count('check'), count('escalate')]).toEqual([3, 3, 1]);
    const rejected = fixture.rows<{ receipt_id: string }>(
      "SELECT receipt_id FROM remote_agent_start_receipt_bindings WHERE preparation_status = 'rejected'"
    );
    expect(rejected).toHaveLength(1);
    // The refused return does not stop the item: escalate is its next step. Escalate ends
    // with nothing after it, so the item stops there, with no limit.
    const attention = JSON.parse(
      await fixture.cli(route.attention, ['workflow', 'attention', '--all', '--json'])
    ) as { items: { kind: string; stoppedIn?: { workflow: string }; limit?: unknown }[] };
    const stopped = attention.items.filter(item => item.kind === 'stopped');
    expect(stopped.map(item => [item.stoppedIn?.workflow, item.limit])).toEqual([
      ['escalate', undefined],
    ]);

    const read = itemReadSchema.parse(
      JSON.parse(await fixture.cli(route.runs, ['workflow', 'runs', '--item', 'issue-1', '--json']))
    );
    const escalated = read.runs.filter(run => run.workflow === 'escalate');
    expect(escalated.map(run => run.cause)).toEqual([
      { kind: 'start_limit', limit: 'build-again-limit', receiptId: rejected[0]?.receipt_id },
    ]);
    // The refused start's receipt links to the start it requested, as that start stands now.
    const inspected = JSON.parse(
      await fixture.cli(route.trigger, ['trigger', 'inspect', rejected[0]?.receipt_id ?? ''])
    ) as { bindings: { atLimit?: unknown }[] };
    expect(inspected.bindings[0]?.atLimit).toMatchObject({
      workflow: 'escalate',
      status: 'complete',
      requestStatus: 'admitted',
      runId: escalated[0]?.id,
    });
    expect(read.startLimits.find(entry => entry.name === 'build-again-limit')).toMatchObject({
      used: 2,
      left: 0,
    });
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

    // A fire-only file whose limit starts a workflow the project does not have: the check of
    // its started workflow checks the at-limit one too.
    const fire = fixture.fireConfig('quick-fire', 'quick', 'pool', 1, HOST, true);
    const document = JSON.parse(readFileSync(fire, 'utf8')) as {
      binding: Record<string, unknown>;
    };
    document.binding.limit = { name: 'quick-limit', starts: 1, atLimit: 'missing-escalate' };
    writeFileSync(fire, JSON.stringify(document));

    const checked = await fixture.attempt(route.trigger, ['trigger', 'check']);
    expect(checked.exitCode).not.toBe(0);
    const fires = (
      JSON.parse(checked.stdout) as { bindings: { file: string; problems: string[] }[] }
    ).bindings.filter(entry => basename(entry.file, '.json') === 'quick-fire');
    expect(fires.map(entry => entry.problems)).toEqual([
      [expect.stringContaining("workflow 'missing-escalate'")],
    ]);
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
