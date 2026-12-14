// @archon-test-isolated
/**
 * A stage the last answer to a run's asks starts (`checkout: "asking-run"`) is refused when
 * the asking run's worktree is gone, and a read-only asking stage hands on the checkout it
 * was given, with a printed recovery that adopts the run holding it. Real git and SQLite; every
 * command and every start it hands off run in this process.
 */
import { describe, expect, test } from 'bun:test';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { trackTempRoots } from '@archon/paths/test-utils';
import {
  answerElsewhere,
  answerTheAsk,
  makeFixture,
  metadata,
  runs,
  settledRuns,
  startAskBuild,
  startBuild,
} from '../test-support/checkout-handoff-fixture';
import { route } from '../test-support/cli-route';

const track = trackTempRoots();

describe('a stage on the checkout the asking run left, once that checkout is gone or forwarded', () => {
  test('an asking worktree removed while the asks were open refuses the start on its receipt', async () => {
    const fixture = await makeFixture(track, 'asks-gone', `printf '{"outcome": "pass"}'`);
    fixture.bindAsks('carry-on-after-answers', 'ask-build', 'carry-on');
    const asking = await startAskBuild(fixture);
    // Completion keeps the worktree its asks will hand on; something removes it later.
    expect(metadata(asking).worktree_disposition).toMatchObject({
      disposition: 'retained',
      reason: 'in_use',
    });
    const worktree = asking.working_path ?? '';
    fixture.git('worktree', 'remove', '--force', worktree);

    await answerTheAsk(fixture);
    const receipts = JSON.parse((await fixture.cli(route.trigger, ['trigger', 'list'])).stdout) as {
      outcome: string;
      reason: string | null;
    }[];
    expect(receipts).toHaveLength(1);
    expect(receipts[0]?.outcome).toBe('unmatched');
    expect(receipts[0]?.reason).toContain(`Checkout: the worktree at '${worktree}'`);
    expect(receipts[0]?.reason).toContain('is gone');
    expect(runs(fixture).map(run => run.workflow_name)).toEqual(['ask-build']);
    // The settled asks' refused start stops the item on the run that left them.
    const { items } = JSON.parse(
      (await fixture.cli(route.attention, ['workflow', 'attention', '--json'])).stdout
    ) as { items: { kind: string }[] };
    expect(items.filter(item => item.kind === 'stopped')).toEqual([
      expect.objectContaining({
        stoppedIn: expect.objectContaining({ runId: asking.id }),
        refused: [expect.objectContaining({ reason: 'checkout_refused' })],
      }),
    ]);
  });

  test('a worktree removed after the asks settled refuses the start when its host drains it', async () => {
    const fixture = await makeFixture(track, 'asks-drained', `printf '{"outcome": "pass"}'`);
    fixture.bindAsks('carry-on-after-answers', 'ask-build', 'carry-on');
    const asking = await startAskBuild(fixture);
    await answerElsewhere(fixture);
    // Settled with the worktree there, so the start was written matched and waits for a drain.
    fixture.git('worktree', 'remove', '--force', asking.working_path ?? '');
    await fixture.cli(route.trigger, ['trigger', 'drain', '--host', 'factory-host']);
    const all = await settledRuns(fixture, 2);
    expect(all.map(run => [run.workflow_name, run.status])).toEqual([
      ['ask-build', 'completed'],
      ['carry-on', 'failed'],
    ]);
    expect(String(metadata(all[1]).error)).toContain('is gone');
    expect(existsSync(asking.working_path ?? '')).toBe(false);
  });

  test('a read-only asking stage hands on its source checkout only while that worktree is there', async () => {
    const fixture = await makeFixture(track, 'asks-forwarded', `printf '{"outcome": "pass"}'`);
    fixture.bind('look-after-build', 'build', 'built', 'ask-look');
    fixture.bindAsks('carry-on-after-answers', 'ask-look', 'carry-on');
    await startBuild(fixture);
    const [build, look] = await settledRuns(fixture, 2);
    expect(look?.workflow_name).toBe('ask-look');
    expect(metadata(look).asks_checkout).toMatchObject({
      handoff: { runId: build?.id },
      worktree: build?.working_path,
    });
    fixture.git('worktree', 'remove', '--force', build?.working_path ?? '');

    await answerTheAsk(fixture);
    const receipts = JSON.parse((await fixture.cli(route.trigger, ['trigger', 'list'])).stdout) as {
      outcome: string;
      reason: string | null;
    }[];
    expect(receipts.find(receipt => receipt.outcome === 'unmatched')?.reason).toContain(
      `the worktree at '${build?.working_path}'`
    );
    expect(runs(fixture).map(run => run.workflow_name)).toEqual(['build', 'ask-look']);
  });

  test('after a read-only asking stage, the printed recovery adopts the run that holds the checkout', async () => {
    const fixture = await makeFixture(track, 'asks-recover', `printf '{"outcome": "pass"}'`);
    fixture.bind('look-after-build', 'build', 'built', 'ask-look');
    // A pointer the asking run's result lacks refuses the start; the checkout is intact.
    fixture.bindAsks('carry-on-after-answers', 'ask-look', 'carry-on', {
      progress: { result: '/missing' },
    });
    await startBuild(fixture);
    const [build] = await settledRuns(fixture, 2);
    const printed = await answerTheAsk(fixture);
    const command = /archon workflow run <stage> (--adopt \S+ --item \S+)/.exec(printed)?.[1];
    expect(command, printed).toBe(`--adopt ${build?.id} --item issue-1`);

    // The printed command, run as printed, continues the build's branch.
    const recovered = await fixture.cli(route.run, [
      'workflow',
      'run',
      'carry-on',
      ...(command ?? '').split(' '),
      '--input',
      'progress=by hand',
    ]);
    expect(recovered.exitCode, recovered.stderr || recovered.stdout).toBe(0);
    const branch = fixture.git('-C', build?.working_path ?? '', 'branch', '--show-current');
    expect(readFileSync(join(fixture.root, 'carry-on'), 'utf8').split(' ')[0]).toBe(branch);
    expect(fixture.git('log', '-1', '--format=%s', branch)).toBe('carry on');
  });
});
