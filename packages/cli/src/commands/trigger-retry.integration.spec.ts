// @archon-test-isolated
/**
 * `archon trigger retry`, through the CLI's operation dispatch: a stage the answered asks
 * would have started, refused at the hand-off because the asking run left its worktree on
 * another branch, is started again from its receipt once the branch is fixed, with the inputs
 * its binding maps. Real git and SQLite; every command and every start it hands off run in
 * this process.
 */
import { describe, expect, test } from 'bun:test';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { trackTempRoots } from '@archon/paths/test-utils';
import { OPERATOR_START_SOURCE_ACTOR } from '@archon/workflows/schemas/resource-start';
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
// work in it, as the incident's builder did (the work keeps the worktree), and one ask. It
// declares `mutates_checkout: false`, which nothing checks at its end: a workflow that does
// not declare it fails there instead (`checkout_off_branch`), so for one that does, the
// hand-off refusal is what stops the next stage.
const ASK_ASTRAY = `name: ask-astray
description: Ask, leaving the worktree on another branch.
mutates_checkout: false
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
  reason: string | null;
  retries_receipt_id: string | null;
  status: string;
  refusal: string | null;
  preparation_error: string | null;
}

// Without the receipts `workflow run` writes for its own starts.
const receipts = (fixture: Fixture): ReceiptRow[] =>
  fixture.rows<ReceiptRow>(
    `SELECT r.id, r.outcome, r.reason, r.retries_receipt_id, b.preparation_status AS status, b.refusal,
            b.preparation_error
       FROM remote_agent_start_receipts r
       JOIN remote_agent_start_receipt_bindings b ON b.receipt_id = r.id
      WHERE r.source_instance_id != '${OPERATOR_START_SOURCE_ACTOR}'
      ORDER BY r.rowid`
  );

/** Put a start limit and a grant on a trigger file's binding, as a pack's round limit does. */
function limitBinding(fixture: Fixture, name: string, fields: Record<string, unknown>): void {
  const path = join(fixture.home, 'triggers', `${name}.json`);
  const file = JSON.parse(readFileSync(path, 'utf8')) as { binding: Record<string, unknown> };
  writeFileSync(path, JSON.stringify({ ...file, binding: { ...file.binding, ...fields } }));
}

/** The limit and grant the admitted or queued request of a receipt carries. */
const requestLimits = (fixture: Fixture, receiptId: string) =>
  fixture.rows<{
    start_limit: string | null;
    grants_limit: string | null;
    granted_by: string | null;
  }>(
    `SELECT start_limit, grants_limit, granted_by FROM remote_agent_resource_start_requests
      WHERE receipt_id = '${receiptId}'`
  );

const retry = (fixture: Fixture, receipt: string, binding?: string, grant = false) =>
  fixture.cli(route.retry, [
    ...['trigger', 'retry', '--receipt', receipt],
    ...(binding === undefined ? [] : ['--binding', binding]),
    ...(grant ? ['--grant'] : []),
  ]);

describe('a start refused at the hand-off, retried from its receipt', () => {
  test('refuses again while the cause remains, then starts once with the binding inputs', async () => {
    const fixture = await makeFixture(track, 'retry', `printf '{"outcome": "pass"}'`);
    writeFileSync(join(fixture.repo, '.archon', 'workflows', 'ask-astray.yaml'), ASK_ASTRAY);
    fixture.git('add', '.');
    fixture.git('commit', '-qm', 'ask-astray');
    fixture.git('push', '-q', 'origin', 'main');
    fixture.bindAsks('carry-on-after-answers', 'ask-astray', 'carry-on', {
      progress: { item: 'answers' },
    });
    // The retried start is admitted under its binding's round limit and grant.
    limitBinding(fixture, 'carry-on-after-answers', {
      limit: { name: 'carry-rounds', starts: 1 },
      grants: 'build-rounds',
    });
    const started = await fixture.run('ask-astray', '--item', 'issue-1');
    expect(started.exitCode, started.stderr).toBe(0);
    const [asking] = await settledRuns(fixture, 1);
    const worktree = asking?.working_path;
    if (!worktree) throw new Error('The asking run recorded no worktree');
    expect(JSON.stringify(metadata(asking).asks_checkout)).toContain("'work'");
    const inWorktree = (...args: string[]): string =>
      Bun.spawnSync(['git', '-C', worktree, ...args])
        .stdout.toString()
        .trim();
    const runBranch = inWorktree('rev-parse', '--abbrev-ref', '@{-1}');

    // The answer's start is refused at the hand-off, as in the incident.
    await answerTheAsk(fixture);
    await fixture.settle();
    const [refused] = receipts(fixture);
    if (!refused) throw new Error('No receipt was written');
    expect(refused).toMatchObject({ outcome: 'unmatched', status: 'rejected' });
    expect(refused.refusal).toContain('checkout_refused');
    expect(refused.preparation_error).toContain("'work'");

    // Still on a wrong branch, another one now: a linked receipt refused again with the
    // current reason, which replaces the old refusal on the asking run's stop.
    inWorktree('checkout', '-q', '-b', 'astray');
    const again = await retry(fixture, refused.id);
    expect(again.exitCode).toBe(2);
    expect(again.stderr).toContain('The retry was refused again');
    expect(again.stderr).toContain("'astray'");
    const second = receipts(fixture)[1];
    if (!second) throw new Error('The retry wrote no receipt');
    expect(second).toMatchObject({
      outcome: 'unmatched',
      retries_receipt_id: refused.id,
      status: 'rejected',
    });
    expect(second.refusal).toContain('checkout_refused');
    expect(second.preparation_error).toContain("'astray'");
    expect(again.stderr).toContain(`archon trigger retry --receipt ${second.id}`);
    const stopped = metadata(runs(fixture)[0]).item_stopped as {
      refused: { receiptId: string }[];
    };
    expect(stopped.refused.map(entry => entry.receiptId)).toEqual([second.id]);

    // A later decision on the item is no part of the refused hand-off: its inputs were
    // frozen when it was refused, and the retry keeps them.
    const looked = await fixture.run('ask-look', '--item', 'issue-1');
    expect(looked.exitCode, looked.stderr).toBe(0);
    await settledRuns(fixture, 2);
    await answerTheAsk(fixture);

    // Fixed: the stage starts on the asking run's branch with the answers its binding maps,
    // and the asking run now records the hand-off execution checks it against.
    inWorktree('checkout', '-q', runBranch);
    const fixed = await retry(fixture, second.id);
    expect(fixed.exitCode, fixed.stderr).toBe(0);
    const all = await settledRuns(fixture, 3);
    expect(all.map(run => [run.workflow_name, run.status])).toEqual([
      ['ask-astray', 'completed'],
      ['ask-look', 'completed'],
      ['carry-on', 'completed'],
    ]);
    const { handoff } = metadata(all[0]).asks_checkout as {
      handoff: { branch: string; commit: string };
    };
    expect(readFileSync(join(fixture.root, 'carry-on'), 'utf8').trim()).toBe(
      `${handoff.branch} ${handoff.commit}`
    );
    const { progress } = readSubrunMetadata(metadata(all[2])).inputs ?? {};
    expect(progress).toEqual([
      expect.objectContaining({
        workflowName: 'ask-astray',
        question: 'Keep going?',
        closedAs: 'answered',
        option: expect.objectContaining({ id: 'go' }),
      }),
    ]);
    const third = receipts(fixture)[2];
    expect(third).toMatchObject({ retries_receipt_id: second.id, status: 'complete' });
    expect(requestLimits(fixture, third?.id ?? '')).toEqual([
      {
        start_limit: expect.stringContaining('carry-rounds'),
        grants_limit: 'build-rounds',
        granted_by: null,
      },
    ]);

    // One retry prepares at most one start: retrying the same receipt replays it.
    const replayed = await retry(fixture, second.id);
    expect(replayed.exitCode, replayed.stderr).toBe(0);
    expect(replayed.stdout).toContain(`already retried as ${third?.id ?? ''}`);
    expect((await settledRuns(fixture, 3)).length).toBe(3);
    expect(receipts(fixture).length).toBe(3);
    // The refused receipts keep what they recorded.
    expect(receipts(fixture).slice(0, 2)).toEqual([refused, second]);

    // A start that was not refused is not retried.
    expect(third?.status).toBe('complete');
    const complete = await retry(fixture, third?.id ?? '');
    expect(complete.exitCode).toBe(2);
    expect(complete.stderr).toContain('has no refused start');

    // Nor one whose binding changed since it was refused.
    writeTrigger(fixture, 'carry-on-after-answers', {
      asksSettled: { workflowName: 'ask-astray', settled: 'any', checkout: 'asking-run' },
    });
    const changed = await retry(fixture, refused.id);
    expect(changed.exitCode).toBe(2);
    expect(changed.stderr).toContain('changed since the start was refused');
    // Nor one whose binding was removed.
    const removal = await fixture.cli(route.trigger, [
      ...['trigger', 'remove', 'carry-on-after-answers'],
    ]);
    expect(removal.exitCode, removal.stderr).toBe(0);
    const removed = await retry(fixture, refused.id);
    expect(removed.exitCode).toBe(2);
    expect(removed.stderr).toContain('the binding was removed');
    expect(receipts(fixture).length).toBe(3);
  });
});

// Ends on item m1 naming item order-1 to start, which holds a part_of link to m1 only once
// the operator records it.
const SPLIT = `name: split
description: Name the items that start.
returns: { node: split, outcome: outcome }
nodes:
  - id: split
    bash: |
      printf '{"outcome": "split", "start": ["order-1"]}'
    output_format:
      type: object
      properties:
        outcome: { type: string, enum: [split] }
        start: { type: array, items: { type: string } }
      required: [outcome, start]
`;

describe('a linked start refused for a missing link, retried once the link exists', () => {
  test('rebuilds the start for the named item, and the stop stops naming it', async () => {
    const fixture = await makeFixture(track, 'retry-linked', `printf '{"outcome": "pass"}'`);
    writeFileSync(join(fixture.repo, '.archon', 'workflows', 'split.yaml'), SPLIT);
    fixture.git('add', '.');
    fixture.git('commit', '-qm', 'split');
    fixture.git('push', '-q', 'origin', 'main');
    const linkedOn = (items: string) => ({
      runEnded: {
        workflowName: 'split',
        outcome: 'split',
        linked: { kind: 'part_of', holder: 'from', items },
      },
    });
    fixture.bind('land-orders', 'split', 'split', 'land');
    writeTrigger(fixture, 'land-orders', linkedOn('/start'));
    // One land per item until a `pinned` run on it resets the count.
    limitBinding(fixture, 'land-orders', {
      limit: { name: 'land-rounds', starts: 1, resetOn: 'pinned' },
    });
    // A second file whose list names nothing in the result: its whole selection is refused.
    fixture.bind('land-missing', 'split', 'split', 'land');
    writeTrigger(fixture, 'land-missing', linkedOn('/missing'));
    const started = await fixture.run('split', '--item', 'm1');
    expect(started.exitCode, started.stderr).toBe(0);
    await settledRuns(fixture, 1);
    const unreadable = receipts(fixture).find(row => row.reason?.includes('land-missing'));
    const refused = receipts(fixture).find(row => row.reason?.includes('land-orders'));
    expect(refused?.refusal).toContain('link_refused');
    expect(unreadable?.refusal).toContain('link_refused');

    // Nothing the operator can fix outside the file makes that list read, so its retry is
    // refused again for the list, not for a binding that no longer matches.
    const list = await retry(fixture, unreadable?.id ?? '');
    expect(list.exitCode).not.toBe(0);
    const listAgain = receipts(fixture).find(row => row.retries_receipt_id === unreadable?.id);
    expect(listAgain?.refusal).toContain('link_refused');
    expect(listAgain?.preparation_error).toContain("linked.items '/missing' did not resolve");

    // Still unlinked: refused again for the same reason, now on its own receipt.
    const again = await retry(fixture, refused?.id ?? '');
    expect(again.exitCode).not.toBe(0);
    const second = receipts(fixture).find(row => row.retries_receipt_id === refused?.id);
    expect(second).toMatchObject({ retries_receipt_id: refused?.id, status: 'rejected' });
    expect(second?.refusal).toContain('link_refused');

    const [{ id: project }] = fixture.rows<{ id: string }>(
      'SELECT id FROM remote_agent_codebases LIMIT 1'
    );
    const linked = await fixture.cli(route.link, [
      ...['link', 'record', '--project', project, '--item', 'order-1', '--kind', 'part_of'],
      ...['--to', 'm1'],
    ]);
    expect(linked.exitCode, linked.stderr).toBe(0);
    const fixed = await retry(fixture, second?.id ?? '');
    expect(fixed.exitCode, fixed.stderr).toBe(0);
    const all = await settledRuns(fixture, 2);
    expect(all.map(run => [run.workflow_name, run.status])).toEqual([
      ['split', 'completed'],
      ['land', 'completed'],
    ]);
    const onItem = fixture.rows<{ key: string }>(
      `SELECT i.key FROM remote_agent_workflow_runs w JOIN remote_agent_items i ON i.id = w.item_id
        WHERE w.workflow_name = 'land'`
    );
    expect(onItem).toEqual([{ key: 'order-1' }]);
    // The causing run's stop no longer names a refusal its retry has started; the list's
    // refusal, retried and refused again, is named by its retry.
    const stop = metadata(all[0]).item_stopped as { refused?: { receiptId: string }[] } | undefined;
    expect((stop?.refused ?? []).map(entry => entry.receiptId)).toEqual([listAgain?.id ?? '']);

    // A second split names order-1 again: its land is refused at the item's limit.
    const again2 = await fixture.run('split', '--item', 'm1');
    expect(again2.exitCode, again2.stderr).toBe(0);
    await fixture.settle();
    const atLimit = receipts(fixture).find(
      row => row.refusal?.includes('start_limit') && row.retries_receipt_id === null
    );
    expect(atLimit?.status).toBe('rejected');

    // Still at the limit: refused again for it, and the refusal names the granted retry.
    const stillAtLimit = await retry(fixture, atLimit?.id ?? '');
    expect(stillAtLimit.exitCode).not.toBe(0);
    expect(stillAtLimit.stderr + stillAtLimit.stdout).toContain('--grant');
    const limitAgain = receipts(fixture).find(row => row.retries_receipt_id === atLimit?.id);
    expect(limitAgain?.refusal).toContain('start_limit');

    // Attention offers the operator's way past the limit on the latest refusal.
    const attention = (await fixture.cli(route.attention, ['workflow', 'attention'])).stdout;
    expect(attention).toContain(
      `one more start: archon trigger retry --receipt ${limitAgain?.id ?? ''} --binding land-orders --grant (recorded as your grant`
    );
    expect(attention).not.toContain('by hand');

    // The operator grants one more start: admitted at the limit, counted as granted and used
    // under the limit it counts under, as granted by the install operator.
    const granted = await retry(fixture, limitAgain?.id ?? '', undefined, true);
    expect(granted.exitCode, granted.stderr).toBe(0);
    expect(granted.stdout).toContain("Granted one more start of start limit 'land-rounds'");
    await fixture.settle();
    const grantedRow = fixture.rows<{ id: string; granted_by: string | null }>(
      `SELECT r.id, b.granted_by FROM remote_agent_start_receipts r
         JOIN remote_agent_start_receipt_bindings b ON b.receipt_id = r.id
        WHERE r.retries_receipt_id = '${limitAgain?.id ?? ''}' AND b.granted_by IS NOT NULL`
    );
    expect(grantedRow).toEqual([{ id: expect.any(String), granted_by: expect.any(String) }]);
    expect(requestLimits(fixture, grantedRow[0]?.id ?? '')).toEqual([
      {
        start_limit: expect.stringContaining('land-rounds'),
        grants_limit: null,
        granted_by: grantedRow[0]?.granted_by,
      },
    ]);
    // A second granted retry of the same refusal replays it and grants nothing more.
    const twice = await retry(fixture, limitAgain?.id ?? '', undefined, true);
    expect(twice.exitCode, twice.stderr).toBe(0);
    expect(twice.stdout).toContain('was already retried');
    await fixture.settle();

    // A run that resets the count lets the retry start it, under the same limit.
    const reset = await fixture.run('pinned', '--item', 'order-1');
    expect(reset.exitCode, reset.stderr).toBe(0);
    await fixture.settle();
    const afterReset = await retry(fixture, limitAgain?.id ?? '');
    expect(afterReset.exitCode, afterReset.stderr).toBe(0);
    await fixture.settle();
    const landed = receipts(fixture)
      .filter(row => row.retries_receipt_id === limitAgain?.id)
      .at(-1);
    expect(landed?.status).toBe('complete');
    expect(requestLimits(fixture, landed?.id ?? '')).toEqual([
      { start_limit: expect.stringContaining('land-rounds'), grants_limit: null, granted_by: null },
    ]);
    const lands = fixture.rows<{ status: string }>(
      `SELECT status FROM remote_agent_workflow_runs WHERE workflow_name = 'land'`
    );
    // The first land, the granted one, and the one after the reset.
    expect(lands).toEqual([
      { status: 'completed' },
      { status: 'completed' },
      { status: 'completed' },
    ]);
  });
});

describe('a receipt that refused several bindings', () => {
  test('retries only a named binding, and refuses one that recorded no start', async () => {
    const fixture = await makeFixture(track, 'retry-select', `printf '{"outcome": "pass"}'`);
    const rejected = (bindingId: string) => ({
      bindingId,
      bindingRevision: null,
      status: 'rejected' as const,
      reason: 'the source rejected it',
    });
    await fixture.outside(async () => {
      const { createWorkflowStore } = await import('@archon/core/workflows/store-adapter');
      await createWorkflowStore().acceptStartReceipt({
        receipt: {
          id: crypto.randomUUID(),
          sourceInstanceId: 'probe',
          deliveryId: 'delivery-1',
          contentDigest: 'digest',
          receivedAt: new Date().toISOString(),
          occurredAt: null,
          sourceActor: null,
        },
        outcome: 'unmatched',
        bindings: [],
        evaluatedBindings: [rejected('b-1'), rejected('b-2')],
        route: { kind: 'redeliver', deliveryId: 'delivery-1' },
      });
    });
    const [receipt] = receipts(fixture);
    const id = receipt?.id ?? '';

    const ambiguous = await retry(fixture, id);
    expect(ambiguous.exitCode).toBe(2);
    expect(ambiguous.stderr).toContain(
      `archon trigger retry --receipt ${id} --binding <binding-id>`
    );
    const unknown = await retry(fixture, id, 'b-3');
    expect(unknown.exitCode).toBe(2);
    expect(unknown.stderr).toContain('has no such binding');
    // Rejected before a start was recorded: nothing to start again, and the refusal names
    // what it said and the route its source offers instead.
    const named = await retry(fixture, id, 'b-2');
    expect(named.exitCode).toBe(2);
    expect(named.stderr).toContain(
      `Binding b-2 of receipt ${id} recorded no start to retry (the source rejected it)`
    );
    expect(named.stderr).toContain('then redeliver delivery delivery-1');
    expect(named.stderr).not.toContain('fire the binding');
    expect(receipts(fixture).map(row => row.id)).toEqual([id, id]);
    // The receipt is a flag: a positional is refused, not read as the receipt.
    const positional = await fixture.cli(route.retry, ['trigger', 'retry', id]);
    expect(positional.exitCode).not.toBe(0);
    expect(receipts(fixture).map(row => row.id)).toEqual([id, id]);
  });
});
