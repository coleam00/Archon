// @archon-test-isolated
/**
 * A stage the last answer to a run's asks starts works on the checkout the asking run left,
 * through an asks-settled binding with `checkout: "asking-run"`. Real git and SQLite; every
 * command and every start it hands off run in this process.
 */
import { describe, expect, test } from 'bun:test';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { trackTempRoots } from '@archon/paths/test-utils';
import {
  answerTheAsk,
  makeFixture,
  metadata,
  settledRuns,
  startAskBuild,
} from '../test-support/checkout-handoff-fixture';
import { route } from '../test-support/cli-route';

const track = trackTempRoots();

describe('a stage on the checkout the asking run left', () => {
  test("answering the last ask starts the stage on the asking run's branch at the commit it ended on", async () => {
    const fixture = await makeFixture(track, 'asks', `printf '{"outcome": "pass"}'`);
    fixture.bindAsks('carry-on-after-answers', 'ask-build', 'carry-on');
    const asking = await startAskBuild(fixture);
    const { handoff } = metadata(asking).asks_checkout as {
      handoff: { runId: string; branch: string; commit: string };
    };
    expect(handoff.runId).toBe(asking.id);
    expect(fixture.git('log', '-1', '--format=%s', handoff.commit)).toBe('asked');

    // A fire has no asking run to take the checkout from.
    const fired = await fixture.cli(route.trigger, [
      'trigger',
      'fire',
      '--binding',
      join(fixture.home, 'triggers', 'carry-on-after-answers.json'),
    ]);
    expect(fired.exitCode).not.toBe(0);
    expect(fired.stderr).toContain('on.asksSettled.checkout');
    // It names the field of the asking run that says which run holds the checkout.
    expect(fired.stderr).toContain('checkout.left.runId');
    const shown = await fixture.cli(route.get, ['workflow', 'get', asking.id, '--json']);
    expect(JSON.parse(shown.stdout).checkout.left).toMatchObject(handoff);

    await answerTheAsk(fixture);
    const all = await settledRuns(fixture, 2);
    expect(all.map(run => [run.workflow_name, run.status])).toEqual([
      ['ask-build', 'completed'],
      ['carry-on', 'completed'],
    ]);
    const read = (name: string): string => readFileSync(join(fixture.root, name), 'utf8').trim();
    // The mutating stage continued on the branch, from the commit the asking run ended on,
    // and its own commit landed there.
    expect(read('carry-on')).toBe(`${handoff.branch} ${handoff.commit}`);
    expect(fixture.git('log', '--format=%s', `main..${handoff.branch}`).split('\n')).toEqual([
      'carry on',
      'asked',
    ]);
    expect(metadata(all[1]).checkout_handoff).toMatchObject({
      runId: asking.id,
      lane: 'continue',
    });
  });

  // Apart from the test above: a copy is cut only while the branch is at the commit, so a
  // mutating stage started by the same answer could move it first.
  test('a read-only stage gets a checkout of its own at the commit the asking run ended on', async () => {
    const fixture = await makeFixture(track, 'asks-copy', `printf '{"outcome": "pass"}'`);
    fixture.bindAsks('look-after-answers', 'ask-build', 'look-again');
    const asking = await startAskBuild(fixture);
    const { handoff } = metadata(asking).asks_checkout as {
      handoff: { branch: string; commit: string };
    };
    await answerTheAsk(fixture);
    const [, look] = await settledRuns(fixture, 2);
    expect(look?.status).toBe('completed');
    const [lookBranch, lookCommit] = readFileSync(join(fixture.root, 'look-again'), 'utf8')
      .trim()
      .split(' ');
    expect(lookCommit).toBe(handoff.commit);
    expect(lookBranch).not.toBe(handoff.branch);
    expect(metadata(look).checkout_handoff).toMatchObject({ runId: asking.id, lane: 'copy' });
  });

  test('a branch that moved after the asking run ended is refused, for a read-only stage too', async () => {
    const fixture = await makeFixture(track, 'asks-moved', `printf '{"outcome": "pass"}'`);
    fixture.bindAsks('carry-on-after-answers', 'ask-build', 'carry-on');
    fixture.bindAsks('look-after-answers', 'ask-build', 'look-again');
    const asking = await startAskBuild(fixture);
    const { handoff } = metadata(asking).asks_checkout as {
      handoff: { branch: string; commit: string };
    };
    // Someone moves the branch while the ask is open.
    const meddled = fixture.git(
      'commit-tree',
      '-p',
      handoff.commit,
      '-m',
      'meddle',
      `${handoff.commit}^{tree}`
    );
    fixture.git('update-ref', `refs/heads/${handoff.branch}`, meddled);

    await answerTheAsk(fixture);
    const all = await settledRuns(fixture, 3);
    expect(all.map(run => [run.workflow_name, run.status]).sort()).toEqual([
      ['ask-build', 'completed'],
      ['carry-on', 'failed'],
      ['look-again', 'failed'],
    ]);
    for (const started of all.slice(1)) {
      const error = String(metadata(started).error);
      expect(error).toContain(handoff.branch);
      expect(error).toContain(asking.id);
    }
    expect(existsSync(join(fixture.root, 'carry-on'))).toBe(false);
    expect(existsSync(join(fixture.root, 'look-again'))).toBe(false);
  });
});
