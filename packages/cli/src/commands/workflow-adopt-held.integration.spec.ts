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
import { loadWorkflowCommands } from '../routes/workflow';
import { runResumeOwner } from '../routes/workflow-run';
import type { CliRoute } from '../test-support/cli-route';

const track = trackTempRoots();

// The detached owner a resume hands its run to, as the CLI's dispatch routes it.
const resumeOwner: CliRoute = async ctx => await runResumeOwner(await loadWorkflowCommands(ctx));

const GATED =
  'name: gated\ndescription: Waits.\nnodes:\n  - id: gate\n    wait: { attention: Go on?, form: approval }\n';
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
  for (const workflow of [first, 'gated']) {
    await fixture.run(workflow, '--branch', 'held');
    await fixture.settle();
  }
  const [ended, holder] = runs(fixture);
  if (!ended || !holder) throw new Error('Expected two runs');
  expect(holder).toMatchObject({ status: 'paused', working_path: ended.working_path });
  return { fixture, ended, holder };
}

test('a failed run whose worktree another run holds is refused on resume and stays failed', async () => {
  const { fixture, ended, holder } = await heldWorktree('fails');
  const resumed = await fixture.cli(resumeOwner, [
    'workflow',
    'run',
    '--internal-resume-run',
    ended.id,
  ]);
  expect(resumed.exitCode).not.toBe(0);
  expect(resumed.stderr + resumed.stdout).toContain(holder.id);
  expect(runs(fixture).map(run => run.status)).toEqual(['failed', 'paused']);
});

/** Adopts the ended run with `workflow` while a paused run holds its worktree. */
async function adoptHeld(workflow: string) {
  const { fixture, ended, holder } = await heldWorktree('build');
  expect(ended.status).toBe('completed');
  // Without --no-queue a writing adopter waits for the holder, like any start.
  const result = await fixture.run(workflow, '--adopt', ended.id, '--no-queue');
  await fixture.settle();
  const adopters = fixture.rows<{ status: string; working_path: string }>(
    `SELECT status, working_path FROM remote_agent_workflow_runs
      WHERE adopted_from_run_id = '${ended.id}'`
  );
  return { fixture, ended, holder, result, adopters };
}

test('with --no-queue, a workflow that writes to its checkout does not adopt a worktree a live run holds', async () => {
  const { fixture, holder, result, adopters } = await adoptHeld('build');
  // It queues behind the holder, so --no-queue refuses it and withdraws its request.
  expect(result.exitCode).toBe(2);
  expect(result.stderr).toContain('--no-queue refuses to queue it');
  expect(adopters).toEqual([]);
  expect(runs(fixture).find(run => run.id === holder.id)?.status).toBe('paused');
});

test('a workflow that only reads its checkout adopts a worktree beside the run that holds it', async () => {
  const { ended, result, adopters } = await adoptHeld('check');
  expect(result.exitCode).toBe(0);
  expect(adopters).toMatchObject([{ status: 'completed', working_path: ended.working_path }]);
});
