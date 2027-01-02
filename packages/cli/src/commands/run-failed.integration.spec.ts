// @archon-test-isolated
/**
 * What follows a run's failure: the stage a run-failed binding names, with no other command,
 * the resume attention advises, and how the failures of a timer's fires show there. Real SQLite;
 * every command and every start it hands off run in this process, but for the owner that resume
 * starts, a process as in production.
 */
import { expect, test } from 'bun:test';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { trackTempRoots } from '@archon/paths/test-utils';
import { itemReadSchema } from '@archon/workflows/item-read';
import { runResumeOwner } from '../routes/workflow-run';
import { loadWorkflowCommands } from '../routes/workflow';
import { type CliRoute, route } from '../test-support/cli-route';
import { timerProgramArguments } from '../triggers/timer-job';
import {
  awaitCompletedRuns,
  makeFixture,
  RUNS_SQL,
  type RunRow,
  runOf,
  runOn,
  PROJECT,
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
  const cause = {
    kind: 'run_failed' as const,
    runId: first?.id ?? '',
    sourceInstanceId: 'build-after-failure',
  };
  // The failed run was started by hand.
  expect(read.runs.map(run => run.cause)).toEqual([{ kind: 'operator_start' }, cause, cause]);
  expect(
    await fixture.cli(route.item, ['item', 'get', '--project', PROJECT, '--item', 'issue-1'])
  ).toContain(`after run ${first?.id.slice(0, 8)} failed`);
});

test('a rule that reads an input the failed workflow does not declare starts nothing until it is corrected', async () => {
  const fixture = await makeFixture(track, 'failed-mistyped');
  // In pack `kit`, whose rules follow only its own workflows.
  const stage = join(fixture.projectRoot, '.archon', 'workflows', 'kit', 'stage-fail');
  mkdirSync(stage, { recursive: true });
  writeFileSync(join(stage, 'stage-fail.yaml'), STAGE_FAIL);
  const bind = (input: string) =>
    fixture.bind(
      'repair-after-failure',
      { runFailed: { workflowName: 'stage-fail', inputs: { issue: { input } } } },
      { workflowName: 'repair' }
    );
  bind('isue');
  const registered = join(fixture.archonHome, 'triggers', 'repair-after-failure.json');
  // The same mistake in a rule a pack wrote, which starts another stage.
  const packed = join(fixture.archonHome, 'triggers', 'packed.json');
  fixture.bind('packed', {
    runFailed: {
      workflowName: 'stage-fail',
      inputs: { issue: { input: 'isue' }, plan: { input: 'plan' } },
    },
  });
  const pack = { key: 'kit', repository: 'github.com/acme/widgets', binding: 'packed' };
  writeFileSync(
    packed,
    JSON.stringify({ ...(JSON.parse(readFileSync(packed, 'utf8')) as object), pack })
  );
  const checked = await fixture.attempt(route.trigger, ['trigger', 'check']);
  const { runFailed } = JSON.parse(checked.stdout) as {
    runFailed: { file: string; fix: string }[];
  };
  const fixes = new Map(runFailed.map(({ file, fix }) => [file, fix]));
  expect(fixes.get(registered)).toContain(`in a copy of ${registered} `);
  expect(fixes.get(registered)).toContain('archon trigger add');
  expect(fixes.get(packed)).toContain(
    'archon pack bindings kit --repo github.com/acme/widgets --apply'
  );

  await fixture.cli(route.run, runOn('stage-fail', 'issue-1'));
  await fixture.settleOutputs();
  // The failure itself is recorded, and attention lists the refused start under it.
  expect(fixture.rows<RunRow>(RUNS_SQL).map(run => [run.workflow_name, run.status])).toEqual([
    ['stage-fail', 'failed'],
  ]);
  const attention = await fixture.cli(route.attention, ['workflow', 'attention', '--all']);
  expect(attention).toContain("input 'issue' reads 'isue', which 'stage-fail' does not declare");
  // Each refused start carries the remedy the check gives its rule.
  for (const fix of fixes.values()) {
    expect(fix).not.toContain('trigger remove');
    expect(attention).toContain(`fix: ${fix}`);
  }

  rmSync(packed);
  bind('issue');
  await fixture.cli(route.run, runOn('stage-fail', 'issue-2'));
  await fixture.settleOutputs();
  const started = fixture.rows<RunRow>(RUNS_SQL).at(-1);
  expect([started?.workflow_name, started?.status]).toEqual(['repair', 'completed']);
  expect(inputsOf(started)).toEqual({ issue: 'i1' });
});

test('a failed run on no item starts nothing', async () => {
  const fixture = await makeFixture(track, 'failed-off-item');
  writeFileSync(join(fixture.projectRoot, '.archon', 'workflows', 'stage-fail.yaml'), STAGE_FAIL);
  fixture.bind('build-after-failure', { runFailed: { workflowName: 'stage-fail' } });
  await fixture.cli(route.run, [...runOf('stage-fail'), '--input', 'plan=p', '--input', 'issue=i']);
  expect((await fixture.settleOutputs()).map(ran => ran.exitCode)).toEqual([1]);
  expect(fixture.rows<RunRow>(RUNS_SQL).map(run => run.workflow_name)).toEqual(['stage-fail']);
});

test("a fire refuses a rule that takes the failed run's checkout, and starts it without", async () => {
  const fixture = await makeFixture(track, 'failed-fire');
  const runFailed = { workflowName: 'stage-fail' };
  const file = join(fixture.archonHome, 'triggers', 'repair-after-failure.json');
  const fire = ['trigger', 'fire', '--binding', file, '--json'];
  fixture.bind(
    'repair-after-failure',
    { runFailed: { ...runFailed, checkout: 'ended-run' } },
    { workflowName: 'repair', isolation: { kind: 'default' } }
  );
  const refused = await fixture.attempt(route.trigger, fire);
  expect(refused.exitCode, refused.stderr).toBe(2);
  expect(JSON.parse(refused.stdout)).toMatchObject({
    refusal: {
      code: 'fire_refused',
      message: expect.stringContaining('on.runFailed.checkout'),
    },
  });
  expect(fixture.rows('SELECT id FROM remote_agent_start_receipts')).toEqual([]);

  fixture.bind('repair-after-failure', { runFailed }, { workflowName: 'repair' });
  await fixture.cli(route.trigger, fire);
  await fixture.settle();
  expect(fixture.rows<RunRow>(RUNS_SQL).map(run => [run.workflow_name, run.status])).toEqual([
    ['repair', 'completed'],
  ]);
});

test("following attention's first command for a failed run does not repeat its completed step", async () => {
  const fixture = await makeFixture(track, 'failed-resume');
  // `fix` acts outside the run: each time it runs adds a line to the run's own file.
  writeFileSync(
    join(fixture.projectRoot, '.archon', 'workflows', 'incident.yaml'),
    `name: incident
description: Fix, then verify.
mutates_checkout: false
inputs:
  mark: { required: true }
nodes:
  - id: fix
    bash: echo fixed >> "fixed-$INPUTS_MARK"
  - id: verify
    depends_on: [fix]
    bash: test -f healthy
`
  );
  const run = [...runOf('incident'), '--input'];
  await fixture.cli(route.run, [...run, 'mark=on-item', '--item', 'issue-1']);
  await fixture.cli(route.run, [...run, 'mark=off-item']);
  expect((await fixture.settleOutputs()).map(ran => ran.exitCode)).toEqual([1, 1]);

  const text = await fixture.cli(route.attention, ['workflow', 'attention', '--all']);
  const runs = fixture.rows<RunRow>(RUNS_SQL);
  const firstCommands = [`stopped:${runs[0]?.id}`, `run-failed:${runs[1]?.id}`].map(ref => {
    expect(text).toContain(ref);
    // What stopped around it, each with the command that shows it, is before the ways to clear it.
    const ways = text.slice(text.indexOf('to clear this', text.indexOf(ref)));
    return /archon (workflow .*)$/m.exec(ways)?.[1];
  });
  expect(firstCommands).toEqual(runs.map(({ id }) => `workflow resume --run ${id}`));

  writeFileSync(join(fixture.projectRoot, 'healthy'), '');
  for (const command of firstCommands) await fixture.cli(route.resume, command?.split(' ') ?? []);
  await awaitCompletedRuns(fixture, 2);
  for (const mark of ['on-item', 'off-item'])
    expect(readFileSync(join(fixture.projectRoot, `fixed-${mark}`), 'utf8')).toBe('fixed\n');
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
  const read = fixture.rows<RunRow>(RUNS_SQL).find(({ id }) => id === newest);
  expect(JSON.parse(read?.metadata ?? '{}').timer).toEqual({
    sourceInstanceId: 'nightly',
    bindingId: 'nightly',
  });

  writeFileSync(passes, '');
  await tick();
  expect(await attention()).toEqual(others);
});
