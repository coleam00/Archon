// @archon-test-isolated
/**
 * A stage a run's end starts on the checkout that run left (`checkout: "ended-run"`) is
 * refused where that checkout cannot be handed on: a branch that moved, a run in place, a
 * workflow pinned in place. Real git and SQLite; every command and every start
 * it hands off run in this process.
 */
import { describe, expect, test } from 'bun:test';
import { basename, join } from 'node:path';
import { trackTempRoots } from '@archon/paths/test-utils';
import {
  bindLoop,
  makeFixture,
  metadata,
  runs,
  settledRuns,
  startBuild,
} from '../test-support/checkout-handoff-fixture';
import { route } from '../test-support/cli-route';

const track = trackTempRoots();

describe('a stage on the checkout the ended run left', () => {
  test('a branch that moved after the ended run is refused, not built on', async () => {
    // The check moves the build branch past the commit the build ended on, then returns it.
    const fixture = await makeFixture(
      track,
      'moved',
      `b=$(git for-each-ref --points-at HEAD --format='%(refname:short)' refs/heads | grep -vx "$(git branch --show-current)")
git commit -q --allow-empty -m meddle
git update-ref "refs/heads/$b" HEAD
printf '{"outcome": "return"}'`
    );
    bindLoop(fixture);
    await startBuild(fixture);
    const all = await settledRuns(fixture, 3);
    expect(all.map(run => [run.workflow_name, run.status])).toEqual([
      ['build', 'completed'],
      ['check', 'completed'],
      ['build', 'failed'],
    ]);
    // The refusal names the run whose hand-off it refused.
    expect(String(metadata(all[2]).error)).toContain(all[0]?.id ?? 'build run');
  });

  test('a run in place leaves no checkout: the start is refused on its receipt', async () => {
    const fixture = await makeFixture(track, 'in-place', `printf '{"outcome": "pass"}'`);
    bindLoop(fixture);
    const started = await fixture.cli(route.run, [
      'workflow',
      'run',
      'build',
      '--no-worktree',
      '--item',
      'issue-1',
    ]);
    expect(started.exitCode, started.stderr).toBe(0);
    expect(runs(fixture).map(run => run.workflow_name)).toEqual(['build']);
    const [receipt] = JSON.parse(
      (await fixture.cli(route.trigger, ['trigger', 'list'])).stdout
    ) as {
      outcome: string;
      reason: string | null;
    }[];
    expect(receipt?.outcome).toBe('unmatched');
    expect(receipt?.reason).toContain(runs(fixture)[0]?.id ?? 'build run');
    // The refusal stops the item on the build run, in the item read and in attention.
    const refused = [
      {
        receiptId: expect.any(String),
        bindingId: 'check-after-build',
        workflow: 'check',
        reason: 'checkout_refused',
        refusedAt: expect.any(String),
      },
    ];
    const read = JSON.parse(
      (await fixture.cli(route.runs, ['workflow', 'runs', '--item', 'issue-1', '--json'])).stdout
    ) as { questions: { kind: string }[] };
    const attention = JSON.parse(
      (await fixture.cli(route.attention, ['workflow', 'attention', '--json'])).stdout
    ) as { items: { kind: string }[] };
    for (const items of [read.questions, attention.items])
      expect(items.filter(item => item.kind === 'stopped')).toEqual([
        expect.objectContaining({
          stoppedIn: expect.objectContaining({ workflow: 'build' }),
          refused,
        }),
      ]);
  });

  test('trigger check reports a workflow pinned in place on either side, and fire refuses', async () => {
    const fixture = await makeFixture(track, 'check', `printf '{"outcome": "pass"}'`);
    fixture.bind('after-pinned', 'pinned', 'built', 'check');
    fixture.bind('pinned-after-build', 'build', 'built', 'pinned');
    const checked = await fixture.cli(route.trigger, ['trigger', 'check']);
    expect(checked.exitCode).not.toBe(0);
    const problems = new Map(
      (
        JSON.parse(checked.stdout) as { runEnded: { file: string; problems: string[] }[] }
      ).runEnded.map(entry => [basename(entry.file, '.json'), entry.problems])
    );
    // One problem each: the pinned ended workflow, and the pinned started one.
    expect(problems.get('after-pinned')).toHaveLength(1);
    expect(problems.get('pinned-after-build')).toHaveLength(1);

    const fired = await fixture.cli(route.trigger, [
      'trigger',
      'fire',
      '--binding',
      join(fixture.home, 'triggers', 'after-pinned.json'),
    ]);
    expect(fired.exitCode).not.toBe(0);
    expect(fired.stderr).toContain(join(fixture.home, 'triggers', 'after-pinned.json'));
  });
});
