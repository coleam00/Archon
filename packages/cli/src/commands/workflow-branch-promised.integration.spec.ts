// @archon-test-isolated
/**
 * A `--branch` start that would reuse a worktree an ended run's open ask has promised to
 * the stage its answer starts. Real git and SQLite; every command runs in this process.
 */
import { describe, expect, test } from 'bun:test';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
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

const FAILS = `name: fails
description: Fails on its branch.
nodes:
  - id: fail
    bash: exit 1
`;

describe('a --branch start on a promised worktree', () => {
  for (const failedFirst of [false, true]) {
    test(`refuses before it creates a run${failedFirst ? ', even when a failed run also holds the worktree,' : ''} and the answer still hands the worktree on`, async () => {
      const fixture = await makeFixture(track, 'branch-promised', `printf '{"outcome": "pass"}'`);
      fixture.bindAsks('carry-on-after-asks', 'ask-build', 'carry-on');
      if (failedFirst) {
        // A failed run on the branch holds the worktree before the asking run reuses it.
        writeFileSync(join(fixture.repo, '.archon', 'workflows', 'fails.yaml'), FAILS);
        fixture.git('add', '.');
        fixture.git('commit', '-qm', 'fails');
        fixture.git('push', '-q', 'origin', 'main');
        await fixture.cli(route.run, ['workflow', 'run', 'fails', '--branch', 'promised']);
        expect(runs(fixture).map(run => run.status)).toEqual(['failed']);
      }
      const asked = await fixture.cli(route.run, [
        ...['workflow', 'run', 'ask-build', '--item', 'issue-1', '--branch', 'promised'],
      ]);
      if (asked.exitCode !== 0) throw new Error(asked.stderr || asked.stdout);
      const asking = (await settledRuns(fixture, failedFirst ? 2 : 1)).at(-1);
      expect(metadata(asking).asks_checkout).toMatchObject({ worktree: asking?.working_path });
      const before = runs(fixture).length;

      const reuse = await fixture.cli(route.run, [
        ...['workflow', 'run', 'build', '--branch', 'promised'],
      ]);
      expect(reuse.exitCode).not.toBe(0);
      // The refusal names the run whose asks hold the worktree.
      expect(reuse.stderr + reuse.stdout).toContain(`run ${asking?.id.slice(0, 8)}`);
      expect(runs(fixture)).toHaveLength(before);

      await answerTheAsk(fixture);
      await fixture.settle();
      expect(
        runs(fixture)
          .filter(run => run.workflow_name !== 'fails')
          .map(run => [run.workflow_name, run.status])
      ).toEqual([
        ['ask-build', 'completed'],
        ['carry-on', 'completed'],
      ]);
    });
  }

  test('a trigger start naming the promised branch refuses before it records a run, and the answer still hands the worktree on', async () => {
    const fixture = await makeFixture(track, 'trigger-promised', `printf '{"outcome": "pass"}'`);
    fixture.bindAsks('carry-on-after-asks', 'ask-build', 'carry-on');
    const asked = await fixture.cli(route.run, [
      ...['workflow', 'run', 'ask-build', '--item', 'issue-1', '--branch', 'promised'],
    ]);
    if (asked.exitCode !== 0) throw new Error(asked.stderr || asked.stdout);
    const [asking] = await settledRuns(fixture, 1);
    // A binding that starts `build` on the branch the asks promised to `carry-on`.
    const triggers = join(fixture.home, 'triggers');
    const { on: _asksSettled, ...sample } = JSON.parse(
      readFileSync(join(triggers, 'carry-on-after-asks.json'), 'utf8')
    ) as { on: unknown; binding: Record<string, unknown> & { launch: Record<string, unknown> } };
    const bindingFile = join(triggers, 'build-on-promised.json');
    writeFileSync(
      bindingFile,
      JSON.stringify({
        ...sample,
        sourceInstanceId: 'build-on-promised',
        binding: {
          ...sample.binding,
          bindingId: 'build-on-promised',
          resource: 'build',
          launch: {
            ...sample.binding.launch,
            workflowName: 'build',
            isolation: { kind: 'worktree', branch: 'promised' },
          },
        },
      })
    );

    const fired = await fixture.cli(route.trigger, ['trigger', 'fire', '--binding', bindingFile]);
    await fixture.settle();
    expect(fired.stderr + fired.stdout).toContain(`run ${asking?.id.slice(0, 8)}`);
    expect(runs(fixture).map(run => run.workflow_name)).toEqual(['ask-build']);

    await answerTheAsk(fixture);
    await fixture.settle();
    const [, carried] = runs(fixture);
    expect([carried?.workflow_name, carried?.status]).toEqual(['carry-on', 'completed']);
    // The bound stage works on the asking run's checkout.
    expect(carried?.working_path).toBe(asking?.working_path);
  });
});
