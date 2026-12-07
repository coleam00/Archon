// @archon-test-isolated
/**
 * `--adopt` and `resume` of an ended run whose worktree a live run works in. Real git and SQLite; every
 * command runs in this process.
 */
import { expect, test } from 'bun:test';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { trackTempRoots } from '@archon/paths/test-utils';
import { makeFixture, runs } from '../test-support/checkout-handoff-fixture';
import { route } from '../test-support/cli-route';

const track = trackTempRoots();

const GATED =
  'name: gated\ndescription: Waits.\nnodes:\n  - id: gate\n    approval: { message: Go on? }\n';
const FAILS = 'name: fails\ndescription: Fails.\nnodes:\n  - id: fail\n    bash: exit 1\n';

/** An ended `first` run whose worktree a paused run holds. */
async function heldWorktree(first: string) {
  const fixture = await makeFixture(track, `held-${first}`, `printf '{"outcome": "pass"}'`);
  const workflows = join(fixture.repo, '.archon', 'workflows');
  writeFileSync(join(workflows, 'gated.yaml'), GATED);
  writeFileSync(join(workflows, 'fails.yaml'), FAILS);
  fixture.git('add', '.');
  fixture.git('commit', '-qm', 'more workflows');
  fixture.git('push', '-q', 'origin', 'main');
  for (const workflow of [first, 'gated'])
    await fixture.cli(route.run, ['workflow', 'run', workflow, '--branch', 'held']);
  const [ended, holder] = runs(fixture);
  if (!ended || !holder) throw new Error('Expected two runs');
  expect(holder).toMatchObject({ status: 'paused', working_path: ended.working_path });
  return { fixture, ended, holder };
}

test('a failed run whose worktree another run holds is refused on resume and stays failed', async () => {
  const { fixture, ended, holder } = await heldWorktree('fails');
  const resumed = await fixture.cli(route.resume, ['workflow', 'resume', ended.id]);
  expect(resumed.exitCode).not.toBe(0);
  expect(resumed.stderr + resumed.stdout).toContain(holder.id);
  expect(runs(fixture).map(run => run.status)).toEqual(['failed', 'paused']);
});

test.each([
  { workflow: 'build', kind: 'writes to' },
  { workflow: 'check', kind: 'only reads' },
])(
  'a workflow that $kind its checkout does not adopt a worktree a live run holds',
  async ({ workflow }) => {
    const { fixture, ended, holder } = await heldWorktree('build');
    expect(ended.status).toBe('completed');
    const adopted = await fixture.cli(route.run, [
      ...['workflow', 'run', workflow, '--adopt', ended.id],
    ]);
    expect(adopted.exitCode).not.toBe(0);
    expect(adopted.stderr + adopted.stdout).toContain(holder.id.slice(0, 8));
    const refused = fixture.rows<{ status: string; adopted_from_run_id: string; metadata: string }>(
      `SELECT status, adopted_from_run_id, metadata FROM remote_agent_workflow_runs
      WHERE id NOT IN ('${ended.id}', '${holder.id}')`
    );
    expect(refused).toMatchObject([{ status: 'cancelled', adopted_from_run_id: ended.id }]);
    const [cancelled] = fixture.rows<{ data: string }>(
      "SELECT data FROM remote_agent_workflow_events WHERE event_type = 'workflow_cancelled'"
    );
    expect(JSON.parse(cancelled?.data ?? '{}')).toMatchObject({ held_by_run_id: holder.id });
  }
);
