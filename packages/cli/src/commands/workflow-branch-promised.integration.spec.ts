// @archon-test-isolated
/**
 * A `--branch` start that would reuse a worktree an ended run's open ask has promised to
 * the stage its answer starts. Real git and SQLite; every command runs in this process.
 */
import { describe, expect, test } from 'bun:test';
import { trackTempRoots } from '@archon/paths/test-utils';
import {
  answerTheAsk,
  makeFixture,
  metadata,
  runs,
  settledRuns,
} from '../test-support/checkout-handoff-fixture';
import { route } from '../test-support/cli-route';

const track = trackTempRoots();

describe('a --branch start on a promised worktree', () => {
  test('refuses before it creates a run, and the answer still hands the worktree on', async () => {
    const fixture = await makeFixture(track, 'branch-promised', `printf '{"outcome": "pass"}'`);
    fixture.bindAsks('carry-on-after-asks', 'ask-build', 'carry-on');
    const asked = await fixture.cli(route.run, [
      ...['workflow', 'run', 'ask-build', '--item', 'issue-1', '--branch', 'promised'],
    ]);
    if (asked.exitCode !== 0) throw new Error(asked.stderr || asked.stdout);
    const [asking] = await settledRuns(fixture, 1);
    expect(metadata(asking).asks_checkout).toMatchObject({ worktree: asking?.working_path });

    const reuse = await fixture.cli(route.run, [
      ...['workflow', 'run', 'build', '--branch', 'promised'],
    ]);
    expect(reuse.exitCode).not.toBe(0);
    expect(reuse.stderr + reuse.stdout).toContain(
      'left open asks that will hand over this checkout'
    );
    expect(runs(fixture)).toHaveLength(1);

    await answerTheAsk(fixture);
    await fixture.settle();
    expect(runs(fixture).map(run => [run.workflow_name, run.status])).toEqual([
      ['ask-build', 'completed'],
      ['carry-on', 'completed'],
    ]);
  });
});
