// @archon-test-isolated
/**
 * A failed run over a cancelled sub-run: attention offers the restart, which works, in place of a
 * resume that fails again, and offers the resume once the run got past that sub-run. Real SQLite;
 * every run executes in this process.
 */
import { expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { trackTempRoots } from '@archon/paths/test-utils';
import { runResumeOwner } from '../routes/workflow-run';
import { loadWorkflowCommands } from '../routes/workflow';
import { unservedCommand } from '../routes/context';
import { type CliRoute, route, workflowRoute } from '../test-support/cli-route';
import {
  type Fixture,
  makeFixture,
  RUNS_SQL,
  type RunRow,
  runOf,
} from '../test-support/run-ended-fixture';

const track = trackTempRoots();

/** `workflow run --internal-resume-run <id>`, the detached owner a resume starts. */
const resumeOwner: CliRoute = async ctx => await runResumeOwner(await loadWorkflowCommands(ctx));

const abandon = workflowRoute(unservedCommand);

/** Write and commit `workflows`, which a restart reads from the base branch. */
function project({ projectRoot }: Fixture, workflows: Record<string, string>): void {
  for (const [name, body] of Object.entries(workflows))
    writeFileSync(
      join(projectRoot, '.archon', 'workflows', `${name}.yaml`),
      `name: ${name}\ndescription: ${name}\nmutates_checkout: false\n${body}`
    );
  const as = ['-c', 'user.name=t', '-c', 'user.email=t@example.com'];
  execFileSync('git', ['add', '.'], { cwd: projectRoot });
  execFileSync('git', [...as, 'commit', '-qm', 'workflows'], { cwd: projectRoot });
}

const runs = (fixture: Fixture): RunRow[] => fixture.rows<RunRow>(RUNS_SQL);

/** Run `parent`, which fails over a run of `kid`, and abandon that one. Returns the parent's id. */
async function failOverAbandonedKid(fixture: Fixture): Promise<string> {
  await fixture.cli(route.run, runOf('parent'));
  await fixture.settleOutputs();
  const kid = runs(fixture).find(run => run.workflow_name === 'kid' && run.status === 'failed');
  await fixture.cli(abandon, ['workflow', 'abandon', '--run', kid?.id ?? '']);
  const parent = runs(fixture).find(run => run.workflow_name === 'parent');
  expect(parent?.status).toBe('failed');
  return parent?.id ?? '';
}

const attention = async (fixture: Fixture): Promise<string[]> =>
  (await fixture.cli(route.attention, ['workflow', 'attention', '--all']))
    .split('\n')
    .map(line => line.trim());

test('a cancelled sub-run leads with the restart, which completes', async () => {
  const fixture = await makeFixture(track, 'child-cancelled');
  const ready = join(fixture.root, 'ready');
  project(fixture, {
    parent: 'nodes:\n  - id: hand-off\n    workflow: kid\n',
    kid: `nodes:\n  - id: work\n    bash: test -f '${ready}'\n`,
  });
  const parent = await failOverAbandonedKid(fixture);

  const lines = await attention(fixture);
  const refused = lines.indexOf(
    'it cannot be resumed: a sub-run was cancelled, and a resume takes it as it ended and fails again'
  );
  expect(refused).toBeGreaterThan(0);
  const command = `workflow restart --run ${parent}`;
  expect(lines[refused + 1]).toStartWith('to clear this, start it again from its record');
  expect(lines[refused + 1]).toEndWith(`archon ${command}`);
  expect(lines.join('\n')).not.toContain('workflow resume');

  writeFileSync(ready, '');
  await fixture.cli(route.restart, command.split(' '));
  await fixture.settle();
  expect(runs(fixture).map(run => run.status)).toEqual([
    ...['failed', 'cancelled'],
    ...['completed', 'completed'],
  ]);
});

test('a cancelled item that left the list keeps the resume of a later failure', async () => {
  const fixture = await makeFixture(track, 'child-left-list');
  const list = join(fixture.root, 'list');
  writeFileSync(list, '["a", "b"]');
  project(fixture, {
    parent: `nodes:
  - id: plan
    always_run: true
    bash: cat '${list}'
  - id: work
    depends_on: [plan]
    workflow: kid
    fan_out: { items: $plan.output, as: part, join: all_success }
  - id: later
    depends_on: [work]
    bash: exit 1
`,
    kid: 'inputs:\n  part: { required: true }\nnodes:\n  - id: work\n    bash: test "$INPUTS_PART" = a\n',
  });
  const parent = await failOverAbandonedKid(fixture);
  const resume = `archon workflow resume --run ${parent}`;
  expect((await attention(fixture)).join('\n')).not.toContain(resume);

  writeFileSync(list, '["a"]');
  await fixture.attempt(resumeOwner, ['workflow', 'run', '--internal-resume-run', parent]);
  // The items start together, so their rows have no fixed order.
  const ended = runs(fixture).map(run => run.status);
  expect(ended.sort()).toEqual(['cancelled', 'completed', 'failed']);
  expect((await attention(fixture)).join('\n')).toContain(resume);
});
