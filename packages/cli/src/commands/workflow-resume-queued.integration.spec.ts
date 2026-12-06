// @archon-test-isolated
/**
 * An operator resumes a failed run once while its resource is full: the command returns at
 * once saying the run is queued, its request waits in the resource's queue, `workflow status`
 * and `workflow attention` show it waiting for the resource, and a wake pass starts it once
 * the slot frees, with no second resume.
 * Real SQLite; every command runs in this process.
 */
import { describe, expect, test } from 'bun:test';
import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { trackTempRoots } from '@archon/paths/test-utils';
import { route } from '../test-support/cli-route';
import { type Fixture, makeFixture } from '../test-support/run-ended-fixture';

const track = trackTempRoots();

// Takes the pool slot and fails until the test writes `ok`.
const FLAKY = `name: flaky
description: Fail until ok exists.
resource: pool
mutates_checkout: false
nodes:
  - id: work
    bash: test -f ok && echo ran >> flaky-ran
`;

/** A failed run of `flaky`, and a run of `held` holding the pool slot until `release`. */
async function failedBehindHolder(fixture: Fixture) {
  writeFileSync(join(fixture.projectRoot, '.archon', 'workflows', 'flaky.yaml'), FLAKY);
  const failed = await fixture.attempt(route.run, ['workflow', 'run', 'flaky', '--no-worktree']);
  expect(failed.exitCode).not.toBe(0);
  const [run] = fixture.rows<{ id: string; status: string }>(
    "SELECT id, status FROM remote_agent_workflow_runs WHERE workflow_name = 'flaky'"
  );
  expect(run?.status).toBe('failed');
  const held = fixture.attempt(route.run, ['workflow', 'run', 'held', '--no-worktree']);
  const started = join(fixture.projectRoot, 'held-started');
  for (let waited = 0; waited < 30_000 && !existsSync(started); waited += 25) await Bun.sleep(25);
  expect(existsSync(started)).toBe(true);
  return { runId: String(run?.id), held };
}

const statusOf = (fixture: Fixture, id: string) =>
  fixture.rows<{ status: string }>(
    `SELECT status FROM remote_agent_workflow_runs WHERE id = '${id}'`
  )[0]?.status;

describe('workflow resume on a full resource', () => {
  test('queues the run, shows it waiting, and a wake starts it once the slot frees', async () => {
    const fixture = await makeFixture(track, 'resume-queued');
    const { runId, held } = await failedBehindHolder(fixture);
    try {
      expect(await fixture.during(route.resume, ['workflow', 'resume', runId])).toBe(0);
      expect(statusOf(fixture, runId)).toBe('paused');
      // Its own start request waits in the resource's queue again.
      expect(
        fixture.rows<{ status: string }>(
          `SELECT status FROM remote_agent_resource_start_requests WHERE id = '${runId}'`
        )
      ).toEqual([{ status: 'queued' }]);
      expect(await fixture.during(route.status, ['workflow', 'status'])).toBe(0);
      expect(await fixture.during(route.attention, ['workflow', 'attention'])).toBe(0);
    } finally {
      writeFileSync(join(fixture.projectRoot, 'ok'), '');
      writeFileSync(join(fixture.projectRoot, 'release'), '');
    }
    // What the commands run during the holder printed lands in the holder's output.
    const { exitCode, stdout } = await held;
    expect(exitCode).toBe(0);
    expect(stdout).toContain("Workflow 'flaky' is queued for its resource");
    // `workflow status` and `workflow attention` each say it waits for the pool.
    expect(stdout.split("queued for resource 'pool'").length - 1).toBeGreaterThanOrEqual(2);
    expect(statusOf(fixture, runId)).toBe('paused');
    // One wake pass, and no second resume, starts it.
    await fixture.cli(route.wake, ['workflow', 'wake']);
    expect(statusOf(fixture, runId)).toBe('completed');
    expect(existsSync(join(fixture.projectRoot, 'flaky-ran'))).toBe(true);
  });

  test('an operator can abandon the queued run while it waits, and no wake starts it', async () => {
    const fixture = await makeFixture(track, 'resume-queued-abandon');
    const { runId, held } = await failedBehindHolder(fixture);
    try {
      expect(await fixture.during(route.resume, ['workflow', 'resume', runId])).toBe(0);
      expect(statusOf(fixture, runId)).toBe('paused');
      expect(await fixture.during(route.abandon, ['workflow', 'abandon', runId])).toBe(0);
      expect(statusOf(fixture, runId)).toBe('cancelled');
    } finally {
      writeFileSync(join(fixture.projectRoot, 'ok'), '');
      writeFileSync(join(fixture.projectRoot, 'release'), '');
    }
    expect((await held).exitCode).toBe(0);
    await fixture.cli(route.wake, ['workflow', 'wake']);
    expect(statusOf(fixture, runId)).toBe('cancelled');
    expect(existsSync(join(fixture.projectRoot, 'flaky-ran'))).toBe(false);
  });
});
