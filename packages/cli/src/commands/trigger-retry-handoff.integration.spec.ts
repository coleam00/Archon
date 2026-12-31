// @archon-test-isolated
/**
 * `archon trigger retry-hand-off --ref stopped:<run-id>`: a trigger file that did not read when a run
 * completed is fixed, and the retry hands the run's end, or its settled asks, on to it as it
 * reads now, once. Real SQLite; every command and every start it hands off run in this process.
 */
import { describe, expect, test } from 'bun:test';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { trackTempRoots } from '@archon/paths/test-utils';
import { OPERATOR_START_SOURCE_ACTOR } from '@archon/workflows/schemas/resource-start';
import { readItemStopped, readSubrunMetadata } from '@archon/workflows/schemas/run-metadata';
import { route } from '../test-support/cli-route';
import {
  completedRuns,
  type Fixture,
  makeFixture,
  RUN_ENDED,
  runOf,
  runOn,
} from '../test-support/run-ended-fixture';

const track = trackTempRoots();

/** The receipts a run's end handed on, not the one of the hand start that began the run. */
const HANDED_ON = `WHERE source_instance_id != '${OPERATOR_START_SOURCE_ACTOR}'`;

const ASKS_SETTLED = {
  asksSettled: {
    workflowName: 'ask-plan',
    settled: 'answered',
    inputs: {
      decisions: { answers: true },
      issue: { input: 'issue' },
      progress: { result: '/summary' },
    },
  },
};

/** Leave the trigger file `name` unreadable where the hand-off reads it. */
function breakFile(fixture: Fixture, name: string): string {
  const triggers = join(fixture.archonHome, 'triggers');
  mkdirSync(triggers, { recursive: true });
  const file = join(triggers, `${name}.json`);
  writeFileSync(file, '{ not json');
  return file;
}

async function retry(fixture: Fixture, runId: string) {
  const done = await fixture.attempt(route.retry, [
    ...['trigger', 'retry-hand-off', '--ref', `stopped:${runId}`, '--json'],
  ]);
  return { exitCode: done.exitCode, body: JSON.parse(done.stdout) as Record<string, unknown> };
}

function stopOf(run: { metadata: string } | undefined) {
  return readItemStopped(JSON.parse(run?.metadata ?? '{}') as Record<string, unknown>);
}

function inputsOf(run: { metadata: string } | undefined) {
  return readSubrunMetadata(JSON.parse(run?.metadata ?? '{}') as Record<string, unknown>).inputs;
}

async function answerAll(fixture: Fixture): Promise<void> {
  const { items } = JSON.parse(
    await fixture.cli(route.attention, ['workflow', 'attention', '--all', '--json'])
  ) as { items: { kind: string; ref: string }[] };
  // The run's asks are the only attention items here.
  for (const { ref } of items.filter(item => item.kind === 'ask'))
    await fixture.cli(route.answer, ['workflow', 'answer', '--ref', ref, '--recommended']);
}

describe('a hand-off a trigger file that did not read left incomplete', () => {
  test('starts the bound stage once the file is fixed, with the inputs it maps from the run end', async () => {
    const fixture = await makeFixture(track, 'handoff-ended');
    const file = breakFile(fixture, 'build-after-plan');
    await fixture.cli(route.run, runOn('stage-a', 'issue-1', 'p1', 'i1'));
    await fixture.settle();
    const [plan] = completedRuns(fixture, 1);
    const runId = plan?.id ?? '';

    // Attention offers the retry on the stop instead of a start by hand.
    const attention = await fixture.cli(route.attention, ['workflow', 'attention']);
    expect(attention).toContain(`archon trigger retry-hand-off --ref stopped:${runId}`);
    expect(attention).not.toContain('by hand or run this workflow again');

    // While the file still does not read, nothing starts, and the refusal says why.
    const early = await retry(fixture, runId);
    expect(early.exitCode).toBe(2);
    expect(early.body).toMatchObject({
      ok: false,
      refusal: {
        code: 'not_handed_on',
        files: [
          {
            file,
            status: 'still_unread',
            reason: expect.stringContaining(file),
            fix: expect.stringContaining(file),
          },
        ],
      },
    });
    completedRuns(fixture, 1);

    // Fixed with a binding that was not there when the run ended: it starts, and is named.
    fixture.bind('build-after-plan', RUN_ENDED);
    const fixed = await retry(fixture, runId);
    expect(fixed).toMatchObject({
      exitCode: 0,
      body: {
        ok: true,
        runId,
        files: [
          {
            file,
            status: 'handed_on',
            starts: [{ outcome: 'matched', bindings: [{ bindingId: 'build-after-plan' }] }],
          },
        ],
      },
    });
    await fixture.settle();
    const runs = completedRuns(fixture, 2);
    expect(runs.map(run => run.workflow_name)).toEqual(['stage-a', 'stage-b']);
    // Mapped from the end of the run, as the hand-off would have: its result and its inputs.
    expect(inputsOf(runs[1])).toMatchObject({ plan: 'planned: p1', issue: 'i1' });
    const receipts = fixture.rows<{ delivery_id: string }>(
      `SELECT delivery_id FROM remote_agent_start_receipts ${HANDED_ON}`
    );
    expect(receipts).toEqual([{ delivery_id: runId }]);
    // The stop no longer lists the file.
    expect(stopOf(runs[0])?.handOffIncomplete).toBeUndefined();

    // Once per run and file: a second retry starts nothing.
    expect(await retry(fixture, runId)).toMatchObject({
      exitCode: 2,
      body: { ok: false, refusal: { code: 'not_incomplete' } },
    });
    await fixture.settle();
    completedRuns(fixture, 2);
  });

  test('starts what the settled asks bind once the file is fixed', async () => {
    const fixture = await makeFixture(track, 'handoff-asks');
    const file = breakFile(fixture, 'build-after-answers');
    await fixture.cli(route.run, [
      ...runOf('ask-plan'),
      ...['--item', 'issue-1', '--input', 'issue=Fix the login page'],
    ]);
    await fixture.settle();
    await answerAll(fixture);
    await fixture.settle();
    const [asking] = completedRuns(fixture, 1);
    const runId = asking?.id ?? '';

    fixture.bind('build-after-answers', ASKS_SETTLED, { workflowName: 'build-answers' });
    expect(await retry(fixture, runId)).toMatchObject({
      exitCode: 0,
      body: { ok: true, files: [{ file, status: 'handed_on', starts: [{ outcome: 'matched' }] }] },
    });
    await fixture.settle();
    const runs = completedRuns(fixture, 2);
    expect(runs.map(run => run.workflow_name)).toEqual(['ask-plan', 'build-answers']);
    expect(inputsOf(runs[1])).toMatchObject({
      issue: 'Fix the login page',
      progress: 'half planned',
      decisions: [
        { question: 'Keep the flag?', closedAs: 'answered', answer: { decision: 'keep' } },
        { question: 'Rename it?', closedAs: 'answered', answer: { decision: 'keep' } },
      ],
    });
    expect(await retry(fixture, runId)).toMatchObject({
      exitCode: 2,
      body: { ok: false, refusal: { code: 'not_incomplete' } },
    });
  });

  test('a file fixed with an input the asking workflow does not declare is handed on as a refused start', async () => {
    const fixture = await makeFixture(track, 'handoff-asks-mistyped');
    const file = breakFile(fixture, 'build-after-answers');
    await fixture.cli(route.run, [
      ...runOf('ask-plan'),
      ...['--item', 'issue-1', '--input', 'issue=Fix the login page'],
    ]);
    await fixture.settle();
    await answerAll(fixture);
    const runId = completedRuns(fixture, 1)[0]?.id ?? '';
    fixture.bind(
      'build-after-answers',
      { asksSettled: { ...ASKS_SETTLED.asksSettled, inputs: { issue: { input: 'isue' } } } },
      { workflowName: 'repair' }
    );
    const reason = expect.stringContaining(
      "input 'issue' reads 'isue', which 'ask-plan' does not declare"
    );
    expect(await retry(fixture, runId)).toMatchObject({
      exitCode: 0,
      body: { files: [{ file, status: 'handed_on', starts: [{ outcome: 'unmatched', reason }] }] },
    });
    await fixture.settle();
    completedRuns(fixture, 1);
  });

  test('a file fixed while the asks are open waits for their settlement, which hands the set on to it once', async () => {
    const fixture = await makeFixture(track, 'handoff-open');
    breakFile(fixture, 'build-after-answers');
    await fixture.cli(route.run, [
      ...runOf('ask-plan'),
      ...['--item', 'issue-1', '--input', 'issue=Fix the login page'],
    ]);
    await fixture.settle();
    const [asking] = completedRuns(fixture, 1);
    const runId = asking?.id ?? '';
    fixture.bind('build-after-answers', ASKS_SETTLED, { workflowName: 'build-answers' });
    expect(await retry(fixture, runId)).toMatchObject({
      exitCode: 2,
      body: {
        ok: false,
        refusal: { code: 'not_handed_on', files: [{ status: 'waits_for_asks' }] },
      },
    });

    // The settlement reads the fixed file, starts the stage, and takes the file off the stop:
    // it was the file's hand-off, so a retry has nothing left to do.
    await answerAll(fixture);
    await fixture.settle();
    const runs = completedRuns(fixture, 2);
    expect(stopOf(runs[0])?.handOffIncomplete).toBeUndefined();
    expect(await retry(fixture, runId)).toMatchObject({
      exitCode: 2,
      body: { ok: false, refusal: { code: 'not_incomplete' } },
    });
    expect(
      fixture.rows<{ n: number }>(
        `SELECT COUNT(*) AS n FROM remote_agent_start_receipts ${HANDED_ON}`
      )
    ).toEqual([{ n: 1 }]);
  });

  test('a file that read at completion but not when the asks settled is handed the set once fixed', async () => {
    const fixture = await makeFixture(track, 'handoff-settle-unread');
    fixture.bind('build-after-answers', ASKS_SETTLED, { workflowName: 'build-answers' });
    await fixture.cli(route.run, [
      ...runOf('ask-plan'),
      ...['--item', 'issue-1', '--input', 'issue=Fix the login page'],
    ]);
    await fixture.settle();
    const file = breakFile(fixture, 'build-after-answers');
    await answerAll(fixture);
    await fixture.settle();
    const [asking] = completedRuns(fixture, 1);
    const runId = asking?.id ?? '';
    // The settlement records the file it could not read on the asking run's stop.
    expect(stopOf(asking)?.handOffIncomplete).toEqual([
      { file, reason: expect.any(String), fix: expect.any(String) },
    ]);

    fixture.bind('build-after-answers', ASKS_SETTLED, { workflowName: 'build-answers' });
    expect(await retry(fixture, runId)).toMatchObject({
      exitCode: 0,
      body: { ok: true, files: [{ file, status: 'handed_on', starts: [{ outcome: 'matched' }] }] },
    });
    await fixture.settle();
    const runs = completedRuns(fixture, 2);
    expect(runs.map(run => run.workflow_name)).toEqual(['ask-plan', 'build-answers']);
    expect(inputsOf(runs[1])).toMatchObject({ issue: 'Fix the login page' });
    expect(await retry(fixture, runId)).toMatchObject({
      exitCode: 2,
      body: { ok: false, refusal: { code: 'not_incomplete' } },
    });
  });

  test('a binding the retry refuses is an ordinary refused start on the stop', async () => {
    const fixture = await makeFixture(track, 'handoff-refused');
    const file = breakFile(fixture, 'build-after-plan');
    await fixture.cli(route.run, runOn('stage-a', 'issue-1', 'p1', 'i1'));
    await fixture.settle();
    const runId = completedRuns(fixture, 1)[0]?.id ?? '';

    // Fixed with a binding whose input names a result field stage A does not return.
    fixture.bind('build-after-plan', {
      runEnded: { ...RUN_ENDED.runEnded, inputs: { plan: { result: '/missing' } } },
    });
    expect(await retry(fixture, runId)).toMatchObject({
      exitCode: 0,
      body: {
        ok: true,
        files: [
          {
            file,
            status: 'handed_on',
            starts: [{ outcome: 'unmatched', reason: expect.stringContaining('missing') }],
          },
        ],
      },
    });
    const stop = stopOf(completedRuns(fixture, 1)[0]);
    expect(stop?.handOffIncomplete).toBeUndefined();
    expect(stop?.refused).toEqual([
      expect.objectContaining({ bindingId: 'build-after-plan', reason: 'inputs_unmapped' }),
    ]);
  });
});
