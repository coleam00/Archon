// @archon-test-isolated
/**
 * A stage a run's end starts on the checkout that run left (`checkout: "ended-run"`) is
 * refused where that checkout cannot be handed on: a branch that moved, a run in place, a
 * workflow pinned in place. Real git and SQLite; every command and every start
 * it hands off run in this process.
 */
import { describe, expect, test } from 'bun:test';
import { writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { trackTempRoots } from '@archon/paths/test-utils';
import {
  bindLoop,
  boundReceipts,
  makeFixture,
  metadata,
  PROJECT,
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

  test('a build that leaves its worktree on another branch fails itself, naming both', async () => {
    // As run 77085b6a did: commit, push, then leave the worktree on a local branch 'work'.
    const fixture = await makeFixture(track, 'off-branch', `printf '{"outcome": "pass"}'`);
    writeFileSync(
      join(fixture.repo, '.archon', 'workflows', 'build.yaml'),
      `name: build
description: Add a commit, then wander off.
returns: { node: commit, outcome: outcome }
nodes:
  - id: commit
    bash: |
      set -e
      echo built > built.txt && git add . && git commit -qm built && git push -q origin HEAD
      git checkout -q -b work
      printf '{"outcome": "built"}'
    output_format:
      type: object
      properties: { outcome: { type: string, enum: [built] } }
      required: [outcome]
`
    );
    // Runs read their definitions from the base branch's remote.
    fixture.git('commit', '-qam', 'build wanders');
    fixture.git('push', '-q', 'origin', 'main');
    bindLoop(fixture);
    const started = await fixture.run('build', '--item', 'issue-1');
    expect(started.exitCode, started.stderr).toBe(0);
    const [build, ...rest] = await settledRuns(fixture, 1);
    expect(rest).toEqual([]);
    expect(build?.status).toBe('failed');
    const recorded = metadata(build);
    expect(recorded.stop_reason).toMatchObject({ reason: 'checkout_off_branch' });
    const [env] = fixture.rows<{ branch_name: string }>(
      `SELECT branch_name FROM remote_agent_isolation_environments WHERE working_path = '${build?.working_path}'`
    );
    expect(String(recorded.error)).toContain("'work'");
    expect(String(recorded.error)).toContain(`'${env?.branch_name}'`);
    // Nothing was moved.
    expect(fixture.git('-C', build?.working_path ?? '', 'branch', '--show-current')).toBe('work');
    // Attention stops the item on the build's own failure, with no refused start.
    const attention = JSON.parse(
      (await fixture.cli(route.attention, ['workflow', 'attention', '--json'])).stdout
    ) as { items: { kind: string; refused?: unknown }[] };
    expect(attention.items.filter(item => item.kind === 'stopped')).toEqual([
      expect.objectContaining({
        stoppedIn: expect.objectContaining({ workflow: 'build', runId: build?.id }),
      }),
    ]);
    expect(attention.items.find(item => item.kind === 'stopped')?.refused ?? []).toEqual([]);
  });

  test('a run in place leaves no checkout: the start is refused on its receipt', async () => {
    const fixture = await makeFixture(track, 'in-place', `printf '{"outcome": "pass"}'`);
    bindLoop(fixture);
    const started = await fixture.run('build', '--no-worktree', '--item', 'issue-1');
    expect(started.exitCode, started.stderr).toBe(0);
    await fixture.settle();
    expect(runs(fixture).map(run => run.workflow_name)).toEqual(['build']);
    const [receipt] = await boundReceipts(fixture);
    expect(receipt?.outcome).toBe('unmatched');
    expect(receipt?.reason).toContain(runs(fixture)[0]?.id ?? 'build run');
    // The refusal stops the item on the build run, in the item read and in attention.
    const refused = [
      {
        startId: expect.any(String),
        receiptId: expect.any(String),
        bindingId: 'check-after-build',
        workflow: 'check',
        reason: 'checkout_refused',
        problem: expect.stringContaining(runs(fixture)[0]?.id ?? 'build run'),
        refusedAt: expect.any(String),
        // Refused at the hand-off after its start was recorded, so a retry can start it.
        retryable: true,
      },
    ];
    const read = JSON.parse(
      (
        await fixture.cli(route.item, [
          'item',
          'get',
          '--project',
          PROJECT,
          '--item',
          'issue-1',
          '--json',
        ])
      ).stdout
    ) as { questions: { kind: string }[] };
    const attention = JSON.parse(
      (await fixture.cli(route.attention, ['workflow', 'attention', '--json'])).stdout
    ) as { items: { kind: string; refused?: { startId: string }[] }[] };
    for (const items of [read.questions, attention.items])
      expect(items.filter(item => item.kind === 'stopped')).toEqual([
        expect.objectContaining({
          stoppedIn: expect.objectContaining({ workflow: 'build' }),
          refused,
        }),
      ]);
    // Attention's text gives the reason the start itself does.
    const startId = attention.items.find(item => item.kind === 'stopped')?.refused?.[0]?.startId;
    const inspected = JSON.parse(
      (await fixture.cli(route.start, ['start', 'inspect', startId ?? ''])).stdout
    ) as { start: { refused: { refusal: { problem: string } } } };
    const text = (await fixture.cli(route.attention, ['workflow', 'attention'])).stdout;
    expect(text).toContain(inspected.start.refused.refusal.problem);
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
