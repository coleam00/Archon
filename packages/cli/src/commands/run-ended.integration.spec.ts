// @archon-test-isolated
/**
 * A run's end starts the stage a run-ended binding names, with no other command: real
 * SQLite, every command and every start it hands off run in this process. One case spawns
 * the CLI, where a run's end hands its start to a real detached `trigger execute`.
 */
import { describe, expect, test } from 'bun:test';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { trackTempRoots } from '@archon/paths/test-utils';
import { itemReadSchema } from '@archon/workflows/item-read';
import { route } from '../test-support/cli-route';
import { queuedStarts } from '../test-support/in-process-executor';
import {
  completedRuns,
  makeFixture,
  RUN_ENDED,
  type RunRow,
  RUNS_SQL,
  runOn,
} from '../test-support/run-ended-fixture';

const track = trackTempRoots();

const inputsOf = (run: RunRow | undefined) =>
  (JSON.parse(run?.metadata ?? '{}') as { inputs?: Record<string, string> }).inputs;

describe('a run-ended binding', () => {
  test('starts the bound stage on the same item with the ended run result, each time it ends', async () => {
    const fixture = await makeFixture(track, 'chain');
    fixture.bind('build-after-plan', RUN_ENDED);
    const listed = JSON.parse(await fixture.cli(route.trigger, ['trigger', 'check'])) as {
      runEnded: { file: string; problems: string[] }[];
    };
    expect(listed.runEnded).toMatchObject([{ problems: [] }]);

    const fireA = fixture.fireConfig('plan', 'stage-a', 'stage-a');
    const startA = async (plan: string): Promise<void> => {
      const inputs = join(fixture.root, `inputs-${plan}.json`);
      writeFileSync(inputs, JSON.stringify({ plan, issue: 'Fix the login page' }));
      await fixture.cli(route.trigger, [
        ...['trigger', 'fire', '--binding', fireA],
        ...['--item', 'issue-1', '--inputs', inputs],
      ]);
      // The fire handed A to an executor, and nothing has run yet.
      expect(queuedStarts()).toHaveLength(1);
      await fixture.settle();
    };
    // Nothing but the end of each A starts its B.
    await startA('first plan');
    completedRuns(fixture, 2);
    await startA('second plan');
    const runs = completedRuns(fixture, 4);

    expect(runs.map(run => run.workflow_name)).toEqual([
      'stage-a',
      'stage-b',
      'stage-a',
      'stage-b',
    ]);
    expect(inputsOf(runs[1])).toEqual({ plan: 'planned: first plan', issue: 'Fix the login page' });
    expect(inputsOf(runs[3])).toEqual({
      plan: 'planned: second plan',
      issue: 'Fix the login page',
    });

    const read = itemReadSchema.parse(
      JSON.parse(await fixture.cli(route.runs, ['workflow', 'runs', '--item', 'issue-1', '--json']))
    );
    expect(read.runs.map(run => run.id)).toEqual(runs.map(run => run.id));
    expect(read.runs.map(run => run.cause)).toEqual([
      { kind: 'receipt', receiptId: expect.any(String), sourceInstanceId: 'plan' },
      { kind: 'run_ended', runId: runs[0]?.id, sourceInstanceId: 'build-after-plan' },
      { kind: 'receipt', receiptId: expect.any(String), sourceInstanceId: 'plan' },
      { kind: 'run_ended', runId: runs[2]?.id, sourceInstanceId: 'build-after-plan' },
    ]);
    expect(read.runs.map(run => run.outcome)).toEqual(['planned', null, 'planned', null]);
    expect(await fixture.cli(route.runs, ['workflow', 'runs', '--item', 'issue-1'])).toContain(
      `after run ${runs[2]?.id.slice(0, 8)} ended`
    );
  });

  test('in a spawned CLI, the end of a run hands the start it caused to a detached executor that runs it', async () => {
    const fixture = await makeFixture(track, 'process');
    fixture.bind('build-after-plan', RUN_ENDED);
    const started = await fixture.spawnCli(runOn('stage-a', 'issue-1'));
    expect(started.exitCode, started.stderr).toBe(0);
    // The CLI exited after A; B runs in the executor A's end spawned.
    for (let waited = 0; waited < 30_000; waited += 50) {
      if (fixture.rows<RunRow>(RUNS_SQL).filter(run => run.status === 'completed').length === 2)
        break;
      await Bun.sleep(50);
    }
    const runs = completedRuns(fixture, 2);
    expect(runs.map(run => run.workflow_name)).toEqual(['stage-a', 'stage-b']);
    expect(inputsOf(runs[1])).toEqual({ plan: 'planned: p1', issue: 'i1' });
  }, 60_000);

  test('a linked binding starts the stage on the order each time a member ends, naming the member', async () => {
    const fixture = await makeFixture(track, 'order');
    fixture.bind('build-order', {
      runEnded: {
        workflowName: 'stage-a',
        outcome: 'planned',
        linked: { kind: 'part_of', holder: 'to' },
        inputs: { plan: { result: '/plan' }, issue: { item: 'key' } },
      },
    });
    // A link names items of a registered project, and the first run registers it.
    await fixture.cli(route.run, [
      ...['workflow', 'run', 'stage-b', '--no-worktree'],
      ...['--input', 'plan=p', '--input', 'issue=i'],
    ]);
    for (const member of ['m1', 'm2'])
      await fixture.cli(route.link, [
        ...['workflow', 'link', '--item', member, '--kind', 'part_of', '--to', 'order-1'],
      ]);
    const plan = async (member: string, count: number): Promise<RunRow[]> => {
      await fixture.cli(route.run, runOn('stage-a', member, member));
      await fixture.settle();
      return completedRuns(fixture, count);
    };
    await plan('m1', 3);
    const runs = await plan('m2', 5);
    expect(runs.map(run => run.workflow_name)).toEqual([
      'stage-b',
      'stage-a',
      'stage-b',
      'stage-a',
      'stage-b',
    ]);

    const order = itemReadSchema.parse(
      JSON.parse(await fixture.cli(route.runs, ['workflow', 'runs', '--item', 'order-1', '--json']))
    );
    expect(order.runs.map(run => [run.id, run.cause])).toEqual([
      [runs[2]?.id, { kind: 'run_ended', runId: runs[1]?.id, sourceInstanceId: 'build-order' }],
      [runs[4]?.id, { kind: 'run_ended', runId: runs[3]?.id, sourceInstanceId: 'build-order' }],
    ]);
    expect(inputsOf(runs[2])).toEqual({ plan: 'planned: m1', issue: 'm1' });
    expect(inputsOf(runs[4])).toEqual({ plan: 'planned: m2', issue: 'm2' });
  });
});
