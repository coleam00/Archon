// @archon-test-isolated
/**
 * A failed run whose `workflow:` child used up a limit: attention says where the limit is, and
 * the command it prints works once that limit is raised where it says. Real SQLite and git;
 * runs execute in this process, but for the owner a resume starts, a process as in production.
 */
import { expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { trackTempRoots } from '@archon/paths/test-utils';
import type { ChildLimit } from '@archon/workflows/schemas/workflow-run';
import { runResumeOwner } from '../routes/workflow-run';
import { loadWorkflowCommands } from '../routes/workflow';
import { type CliRoute, route } from '../test-support/cli-route';
import { installPack } from '../test-support/installed-pack';
import {
  awaitCompletedRuns,
  type Fixture,
  makeFixture,
  PROJECT,
  RUNS_SQL,
  type RunRow,
  runOf,
} from '../test-support/run-ended-fixture';

const track = trackTempRoots();

/** `workflow run --internal-resume-run <id>`, the detached owner a resume starts. */
const resumeOwner: CliRoute = async ctx => await runResumeOwner(await loadWorkflowCommands(ctx));

/** Needs three rounds. */
const rounds = (max: number) => `name: kid
description: Three rounds.
mutates_checkout: false
nodes:
  - id: group
    loop_group:
      max_iterations: ${String(max)}
      until_bash: test "$(wc -l < rounds)" -ge 3
      nodes:
        - id: round
          bash: echo round >> rounds
`;

/** Needs two work units. */
const budget = (max: number) => `name: kid
description: Two steps.
mutates_checkout: false
budget: { max_work_units: ${String(max)} }
nodes:
  - id: one
    bash: echo one
  - id: two
    depends_on: [one]
    bash: echo two
`;

/** Records each time its own step runs, then starts `child`. */
const caller = (name: string, child: string, more = '') => `name: ${name}
description: Act, then hand off.
nodes:
  - id: act
    bash: echo acted >> acted-${name}
  - id: hand-off
    depends_on: [act]
    workflow: ${child}
${more}`;

const workflowFile = (root: string, name: string): string =>
  join(root, '.archon', 'workflows', `${name}.yaml`);

/** Commit the project's files, which a worktree run and a restart start from. */
function commitProject(projectRoot: string): void {
  const as = ['-c', 'user.name=t', '-c', 'user.email=t@example.com'];
  execFileSync('git', ['add', '.'], { cwd: projectRoot });
  execFileSync('git', [...as, 'commit', '-qm', 'workflows'], { cwd: projectRoot });
}

const parentId = (fixture: Fixture): string =>
  fixture.rows<RunRow>(RUNS_SQL).find(run => run.workflow_name === 'parent')?.id ?? '';

interface FailedEntry {
  failed: { resumeRefusal: string | null; childLimits?: ChildLimit[] };
  lines: string[];
}

async function failedEntry(fixture: Fixture): Promise<FailedEntry> {
  const json = await fixture.cli(route.attention, ['workflow', 'attention', '--all', '--json']);
  const { items } = JSON.parse(json) as {
    items: { kind: string; failed: FailedEntry['failed'] }[];
  };
  const item = items.find(({ kind }) => kind === 'run_failed');
  if (item === undefined) throw new Error('The failed run is not listed.');
  const text = await fixture.cli(route.attention, ['workflow', 'attention', '--all']);
  return { failed: item.failed, lines: text.split('\n').map(line => line.trim()) };
}

const commandOf = (line: string | undefined): string[] =>
  /archon (workflow .*)$/.exec(line ?? '')?.[1]?.split(' ') ?? [];

/** Resume the parent in this process, as its limit still is, and expect it to fail again. */
async function resumeFailsAgain(fixture: Fixture): Promise<void> {
  const id = parentId(fixture);
  await fixture.attempt(resumeOwner, ['workflow', 'run', '--internal-resume-run', id]);
  const parent = fixture.rows<RunRow>(RUNS_SQL).find(run => run.id === id);
  expect(parent?.status).toBe('failed');
}

test("rounds used up in a child's child: raised there, the printed resume completes and repeats nothing", async () => {
  const fixture = await makeFixture(track, 'child-rounds');
  const { projectRoot } = fixture;
  writeFileSync(workflowFile(projectRoot, 'parent'), caller('parent', 'middle'));
  writeFileSync(workflowFile(projectRoot, 'middle'), caller('middle', 'kid'));
  writeFileSync(workflowFile(projectRoot, 'kid'), rounds(1));
  await fixture.cli(route.run, runOf('parent'));
  await fixture.settleOutputs();
  await resumeFailsAgain(fixture);

  const { failed, lines } = await failedEntry(fixture);
  expect(failed).toMatchObject({
    resumeRefusal: null,
    childLimits: [{ workflow: 'kid', limit: 'max_iterations' }],
  });
  const limit = lines.indexOf(
    'the limit is in kid, which it started: a loop_group in it used all its max_iterations'
  );
  expect(limit).toBeGreaterThan(0);
  expect(lines[limit + 1]).toStartWith(
    'to clear this, raise max_iterations in kid, then resume it;'
  );
  expect(lines[limit + 2]).toStartWith('or raise max_iterations in kid, then start it again');

  writeFileSync(workflowFile(projectRoot, 'kid'), rounds(5));
  await fixture.cli(route.resume, commandOf(lines[limit + 1]));
  await awaitCompletedRuns(fixture, 3);
  for (const name of ['parent', 'middle'])
    expect(readFileSync(join(projectRoot, `acted-${name}`), 'utf8')).toBe('acted\n');
});

test("a fan-out child's used-up budget is raised in the run's own checkout, where a resume reads it", async () => {
  const fixture = await makeFixture(track, 'child-budget');
  const { projectRoot } = fixture;
  const fanOut = '    fan_out: { items: \'["a", "b"]\', as: part, join: all_success }\n';
  writeFileSync(workflowFile(projectRoot, 'parent'), caller('parent', 'kid', fanOut));
  const kid = (max: number) =>
    budget(max).replace('nodes:', 'inputs:\n  part: { required: true }\nnodes:');
  writeFileSync(workflowFile(projectRoot, 'kid'), kid(1));
  commitProject(projectRoot);
  await fixture.cli(route.run, ['workflow', 'run', '--workflow', 'parent', '--project', PROJECT]);
  await fixture.settleOutputs();

  // Raised in the project only, the resume does not see it.
  writeFileSync(workflowFile(projectRoot, 'kid'), kid(9));
  await resumeFailsAgain(fixture);

  const { failed, lines } = await failedEntry(fixture);
  const checkout = failed.childLimits?.[0]?.checkout ?? '';
  expect(checkout).not.toBe('');
  expect(checkout).not.toBe(projectRoot);
  expect(failed).toMatchObject({
    resumeRefusal: null,
    childLimits: [{ workflow: 'kid', limit: 'budget_refused', checkout }],
  });
  const resume = lines.find(line => line.startsWith('to clear this'));
  expect(resume).toStartWith(
    `to clear this, raise or change the budget in kid in this run's checkout (${checkout}), then resume it;`
  );
  writeFileSync(workflowFile(checkout, 'kid'), kid(9));
  await fixture.cli(route.resume, commandOf(resume));
  await awaitCompletedRuns(fixture, 3);
  expect(readFileSync(join(checkout, 'acted-parent'), 'utf8')).toBe('acted\n');
});

test("a limit in an installed pack's child refuses the resume, and the printed restart gets past it", async () => {
  const fixture = await makeFixture(track, 'child-installed');
  const { projectRoot, archonHome } = fixture;
  installPack(archonHome, { kid: rounds(1) });
  writeFileSync(workflowFile(projectRoot, 'parent'), caller('parent', 'acme/stages:kid'));
  commitProject(projectRoot);
  await fixture.cli(route.run, runOf('parent'));
  await fixture.settleOutputs();

  // The pack's limit raised, the resume still runs the pack the parent started with.
  installPack(archonHome, { kid: rounds(5) });
  await resumeFailsAgain(fixture);

  const { failed, lines } = await failedEntry(fixture);
  expect(failed.resumeRefusal).toBe('child_limit');
  expect(lines.join('\n')).not.toContain('workflow resume');
  const restart = lines.find(line => line.startsWith('to clear this'));
  expect(restart).toStartWith(
    'to clear this, raise max_iterations in acme/stages:kid, then start it again from its record, which runs every step again'
  );
  await fixture.cli(route.restart, commandOf(restart));
  await fixture.settle();
  expect(fixture.rows<RunRow>(RUNS_SQL).map(run => run.status)).toEqual([
    ...['failed', 'failed'],
    ...['completed', 'completed'],
  ]);
});

test('a child that failed below its limits leaves the ordinary resume advice', async () => {
  const fixture = await makeFixture(track, 'child-ordinary');
  const { projectRoot } = fixture;
  writeFileSync(workflowFile(projectRoot, 'parent'), caller('parent', 'kid'));
  writeFileSync(workflowFile(projectRoot, 'kid'), budget(9).replace('echo two', 'exit 1'));
  await fixture.cli(route.run, runOf('parent'));
  await fixture.settleOutputs();
  const { failed, lines } = await failedEntry(fixture);
  expect(failed.resumeRefusal).toBeNull();
  expect(failed).not.toHaveProperty('childLimits');
  expect(lines.find(line => line.startsWith('to clear this'))).toStartWith(
    'to clear this, fix what its error names, then resume it;'
  );
});
