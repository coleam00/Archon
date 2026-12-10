// @archon-test-isolated
/**
 * `archon trigger retry`: a stage the answered asks would have started, refused at the
 * hand-off because the asking run left its worktree on another branch, is started again from
 * its receipt once the branch is fixed, with the inputs its binding maps. Real git and
 * SQLite; every command and every start it hands off run in this process.
 */
import { describe, expect, test } from 'bun:test';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { trackTempRoots } from '@archon/paths/test-utils';
import { readSubrunMetadata } from '@archon/workflows/schemas/run-metadata';
import {
  answerTheAsk,
  makeFixture,
  metadata,
  runs,
  settledRuns,
  writeTrigger,
  type Fixture,
} from '../test-support/checkout-handoff-fixture';
import { route } from '../test-support/cli-route';

const track = trackTempRoots();

// Commits and publishes, then leaves its worktree on a branch of its own with unfinished
// work in it, as the incident's builder did (the work keeps the worktree), and one ask.
const ASK_ASTRAY = `name: ask-astray
description: Ask, leaving the worktree on another branch.
returns: { node: commit, asks: asks }
nodes:
  - id: commit
    bash: |
      set -e
      echo asked > asked.txt && git add . && git commit -qm "asked" && git push -q origin HEAD
      git checkout -q -b work && echo unfinished >> asked.txt
      printf '%s' '${JSON.stringify({
        summary: 'asked',
        asks: [
          {
            question: 'Keep going?',
            context: 'Half built.',
            options: [
              { id: 'go', does: 'Go on.', cost: 'Time.' },
              { id: 'stop', does: 'Stop.', cost: 'Work.' },
            ],
            recommendation: { option: 'go', why: 'It is half built.' },
            artifacts: [],
          },
        ],
      })}'
    output_format:
      type: object
      properties: { summary: { type: string } }
      required: [summary]
`;

interface ReceiptRow {
  id: string;
  outcome: string;
  retries_receipt_id: string | null;
  status: string;
  refusal: string | null;
  preparation_error: string | null;
}

const receipts = (fixture: Fixture): ReceiptRow[] =>
  fixture.rows<ReceiptRow>(
    `SELECT r.id, r.outcome, r.retries_receipt_id, b.preparation_status AS status, b.refusal,
            b.preparation_error
       FROM remote_agent_start_receipts r
       JOIN remote_agent_start_receipt_bindings b ON b.receipt_id = r.id
      ORDER BY r.rowid`
  );

const retry = (fixture: Fixture, receiptId: string) =>
  fixture.cli(route.trigger, ['trigger', 'retry', receiptId]);

describe('a start refused at the hand-off, retried from its receipt', () => {
  test('refuses again while the cause remains, then starts once with the binding inputs', async () => {
    const fixture = await makeFixture(track, 'retry', `printf '{"outcome": "pass"}'`);
    writeFileSync(join(fixture.repo, '.archon', 'workflows', 'ask-astray.yaml'), ASK_ASTRAY);
    fixture.git('add', '.');
    fixture.git('commit', '-qm', 'ask-astray');
    fixture.git('push', '-q', 'origin', 'main');
    fixture.bindAsks('carry-on-after-answers', 'ask-astray', 'carry-on', {
      progress: { answers: true },
    });
    const started = await fixture.cli(route.run, [
      ...['workflow', 'run', 'ask-astray', '--item', 'issue-1'],
    ]);
    expect(started.exitCode, started.stderr).toBe(0);
    const [asking] = await settledRuns(fixture, 1);
    if (!asking?.working_path) throw new Error('The asking run recorded no worktree');
    expect(JSON.stringify(metadata(asking).asks_checkout)).toContain("'work'");

    // The answer's start is refused at the hand-off, as in the incident.
    await answerTheAsk(fixture);
    await fixture.settle();
    const [refused] = receipts(fixture);
    if (!refused) throw new Error('No receipt was written');
    expect(refused).toMatchObject({ outcome: 'unmatched', status: 'rejected' });
    expect(refused.refusal).toContain('checkout_refused');

    // Still on the wrong branch: a linked receipt refused again with the current reason,
    // which replaces the old refusal on the asking run's stop.
    const again = await retry(fixture, refused.id);
    expect(again.exitCode).not.toBe(0);
    expect(again.stderr).toContain('The retry was refused again');
    expect(again.stderr).toContain("'work'");
    const second = receipts(fixture)[1];
    if (!second) throw new Error('The retry wrote no receipt');
    expect(second).toMatchObject({
      outcome: 'unmatched',
      retries_receipt_id: refused.id,
      status: 'rejected',
    });
    expect(second.refusal).toContain('checkout_refused');
    expect(again.stderr).toContain(`archon trigger retry ${second.id}`);
    const stopped = metadata(runs(fixture)[0]).item_stopped as {
      refused: { receiptId: string }[];
    };
    expect(stopped.refused.map(entry => entry.receiptId)).toEqual([second.id]);

    // Fixed: the stage starts on the asking run's branch with the answers its binding maps,
    // and the asking run now records the hand-off execution checks it against.
    Bun.spawnSync(['git', '-C', asking.working_path, 'checkout', '-q', '-']);
    const fixed = await retry(fixture, second.id);
    expect(fixed.exitCode, fixed.stderr).toBe(0);
    const all = await settledRuns(fixture, 2);
    expect(all.map(run => [run.workflow_name, run.status])).toEqual([
      ['ask-astray', 'completed'],
      ['carry-on', 'completed'],
    ]);
    const { handoff } = metadata(all[0]).asks_checkout as {
      handoff: { branch: string; commit: string };
    };
    expect(readFileSync(join(fixture.root, 'carry-on'), 'utf8').trim()).toBe(
      `${handoff.branch} ${handoff.commit}`
    );
    const { progress } = readSubrunMetadata(metadata(all[1])).inputs ?? {};
    expect(progress).toEqual([
      expect.objectContaining({
        question: 'Keep going?',
        closedAs: 'answered',
        option: expect.objectContaining({ id: 'go' }),
      }),
    ]);
    const third = receipts(fixture)[2];
    expect(third).toMatchObject({ retries_receipt_id: second.id, status: 'complete' });

    // One retry prepares at most one start: retrying the same receipt replays it.
    const replayed = await retry(fixture, second.id);
    expect(replayed.exitCode, replayed.stderr).toBe(0);
    expect(replayed.stderr).toContain(`already retried as ${third?.id ?? ''}`);
    expect((await settledRuns(fixture, 2)).length).toBe(2);
    expect(receipts(fixture).length).toBe(3);

    // A start that was not refused is not retried.
    const complete = await retry(fixture, third?.id ?? '');
    expect(complete.exitCode).not.toBe(0);
    expect(complete.stderr).toContain('has no refused start');

    // Nor one whose binding changed since it was refused.
    writeTrigger(fixture, 'carry-on-after-answers', {
      asksSettled: { workflowName: 'ask-astray', settled: 'any', checkout: 'asking-run' },
    });
    const changed = await retry(fixture, refused.id);
    expect(changed.exitCode).not.toBe(0);
    expect(changed.stderr).toContain('changed since the start was refused');
    expect(receipts(fixture).length).toBe(3);
  });
});
