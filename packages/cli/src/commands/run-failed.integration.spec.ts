// @archon-test-isolated
/**
 * A run's failure starts the stage a run-failed binding names, with no other command: real
 * SQLite, every command and every start it hands off run in this process. And how the failures of
 * a timer's fires show in attention.
 */
import { expect, test } from 'bun:test';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { trackTempRoots } from '@archon/paths/test-utils';
import { itemReadSchema } from '@archon/workflows/item-read';
import { runResumeOwner } from '../routes/workflow-run';
import { loadWorkflowCommands } from '../routes/workflow';
import { type CliRoute, route } from '../test-support/cli-route';
import { timerProgramArguments } from '../triggers/timer-job';
import {
  makeFixture,
  RUNS_SQL,
  type RunRow,
  runOf,
  runOn,
} from '../test-support/run-ended-fixture';

const track = trackTempRoots();

/** `workflow run --internal-resume-run <id>`, the detached owner a resume starts. */
const resumeOwner: CliRoute = async ctx => await runResumeOwner(await loadWorkflowCommands(ctx));

const STAGE_FAIL = `name: stage-fail
description: Fail on its item.
mutates_checkout: false
inputs:
  plan: { required: true }
  issue: { required: true }
nodes:
  - id: work
    bash: exit 1
`;

const inputsOf = (run: RunRow | undefined) =>
  (JSON.parse(run?.metadata ?? '{}') as { inputs?: Record<string, string> }).inputs;

test('each failure of a run on an item starts the bound stage on that item, once', async () => {
  const fixture = await makeFixture(track, 'failed');
  writeFileSync(join(fixture.projectRoot, '.archon', 'workflows', 'stage-fail.yaml'), STAGE_FAIL);
  fixture.bind('build-after-failure', {
    runFailed: {
      workflowName: 'stage-fail',
      inputs: { plan: { input: 'plan' }, issue: { item: 'key' } },
    },
  });
  const listed = JSON.parse(await fixture.cli(route.trigger, ['trigger', 'check'])) as {
    runFailed: { problems: string[] }[];
  };
  expect(listed.runFailed).toMatchObject([{ problems: [] }]);

  await fixture.cli(route.run, runOn('stage-fail', 'issue-1'));
  const [failed, ...after] = await fixture.settleOutputs();
  expect(failed?.exitCode).not.toBe(0);
  expect(after.map(ran => ran.exitCode)).toEqual([0]);
  const [first, started] = fixture.rows<RunRow>(RUNS_SQL);
  expect([first?.workflow_name, first?.status]).toEqual(['stage-fail', 'failed']);
  expect([started?.workflow_name, started?.status]).toEqual(['stage-b', 'completed']);
  expect(inputsOf(started)).toEqual({ plan: 'p1', issue: 'issue-1' });

  // Resumed, it fails again: a new failure starts the stage again; nothing replays the first.
  await fixture.attempt(resumeOwner, ['workflow', 'run', '--internal-resume-run', first?.id ?? '']);
  await fixture.settle();
  const runs = fixture.rows<RunRow>(RUNS_SQL);
  expect(runs.map(run => [run.workflow_name, run.status])).toEqual([
    ['stage-fail', 'failed'],
    ['stage-b', 'completed'],
    ['stage-b', 'completed'],
  ]);

  const read = itemReadSchema.parse(
    JSON.parse(await fixture.cli(route.runs, ['workflow', 'runs', '--item', 'issue-1', '--json']))
  );
  const cause = {
    kind: 'run_failed' as const,
    runId: first?.id ?? '',
    sourceInstanceId: 'build-after-failure',
  };
  // The failed run was started by hand.
  expect(read.runs.map(run => run.cause)).toEqual([{ kind: 'operator_start' }, cause, cause]);
  expect(await fixture.cli(route.runs, ['workflow', 'runs', '--item', 'issue-1'])).toContain(
    `after run ${first?.id.slice(0, 8)} failed`
  );
});

test('a failed run on no item starts nothing', async () => {
  const fixture = await makeFixture(track, 'failed-off-item');
  writeFileSync(join(fixture.projectRoot, '.archon', 'workflows', 'stage-fail.yaml'), STAGE_FAIL);
  fixture.bind('build-after-failure', { runFailed: { workflowName: 'stage-fail' } });
  await fixture.cli(route.run, [...runOf('stage-fail'), '--input', 'plan=p', '--input', 'issue=i']);
  expect((await fixture.settleOutputs()).map(ran => ran.exitCode)).toEqual([1]);
  expect(fixture.rows<RunRow>(RUNS_SQL).map(run => run.workflow_name)).toEqual(['stage-fail']);
});

test("the fires of an installed timer's job are its ticks: their failures are one entry until a tick completes", async () => {
  const fixture = await makeFixture(track, 'timer-failures');
  const passes = join(fixture.root, 'passes');
  writeFileSync(
    join(fixture.projectRoot, '.archon', 'workflows', 'nightly.yaml'),
    `name: nightly\ndescription: Report.\nmutates_checkout: false\nnodes:\n  - id: report\n    bash: test -e '${passes}'\n`
  );
  const file = fixture.fireConfig('nightly', 'nightly', 'nightly');
  // A file with no schedule has no timer, however its fire is spelled.
  const fireOnly = fixture.fireConfig('by-hand', 'nightly', 'nightly');
  writeFileSync(
    file,
    JSON.stringify({
      ...JSON.parse(readFileSync(file, 'utf8')),
      schedule: { intervalSeconds: 60, runAtLoad: false },
    })
  );
  const fire = async (args: readonly string[]): Promise<string> => {
    await fixture.cli(route.trigger, args.slice(args.indexOf('trigger')));
    await fixture.settleOutputs();
    return fixture.rows<RunRow>(RUNS_SQL).at(-1)?.id ?? '';
  };
  const tick = () => fire(timerProgramArguments(file));
  const attention = async () =>
    (
      JSON.parse(await fixture.cli(route.attention, ['workflow', 'attention', '--all', '--json']))
        .items as { ref: string; failedIn: { runId: string }; timer?: { count: number } }[]
    )
      .map(({ ref, failedIn, timer }) => [ref, failedIn.runId, timer?.count])
      .sort();

  await tick();
  const newest = await tick();
  const byHand = await fire(['trigger', 'fire', '--binding', file]);
  const fired = await fire(timerProgramArguments(fireOnly));
  const others = [byHand, fired].map(id => [`run-failed:${id}`, id, undefined]).sort();
  expect(await attention()).toEqual([...others, ['run-failed:timer:nightly:nightly', newest, 2]]);
  expect(await fixture.cli(route.attention, ['workflow', 'attention', '--all'])).toContain(
    'nightly failed 2 times since '
  );
  const read = JSON.parse(await fixture.cli(route.get, ['workflow', 'get', newest, '--json']));
  expect(read.metadata.timer).toEqual({ sourceInstanceId: 'nightly', bindingId: 'nightly' });

  writeFileSync(passes, '');
  await tick();
  expect(await attention()).toEqual(others);
});
