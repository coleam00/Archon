// @archon-test-isolated
/**
 * The last answer to a run's asks starts the stage an asks-settled binding names: real
 * SQLite, every command and every start it hands off run in this process.
 */
import { describe, expect, test } from 'bun:test';
import { rmSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { trackTempRoots } from '@archon/paths/test-utils';
import { answerAttentionItemResultSchema } from '@archon/core/operations/attention-operations';
import { itemReadSchema } from '@archon/workflows/item-read';
import { route } from '../test-support/cli-route';
import { queuedStarts } from '../test-support/in-process-executor';
import {
  completedRuns,
  type Fixture,
  HOST,
  makeFixture,
  type RunRow,
  RUNS_SQL,
  runOf,
  PROJECT,
} from '../test-support/run-ended-fixture';

const track = trackTempRoots();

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

const askPlan = async (fixture: Fixture) => {
  await fixture.cli(route.run, [
    ...runOf('ask-plan'),
    ...['--item', 'issue-1', '--input', 'issue=Fix the login page'],
  ]);
  await fixture.settle();
};

const openAsks = async (fixture: Fixture) =>
  (
    JSON.parse(
      await fixture.cli(route.attention, ['workflow', 'attention', '--all', '--json'])
    ) as {
      items: { kind: string; ref: string; message: string }[];
    }
  ).items;

describe('an asks-settled binding', () => {
  test('starts the bound stage on the item once the last ask is answered, with every answer', async () => {
    const fixture = await makeFixture(track, 'asks');
    fixture.bind('build-after-answers', ASKS_SETTLED, { workflowName: 'build-answers' });
    await askPlan(fixture);
    const items = await openAsks(fixture);
    const refOf = (message: string): string =>
      items.find(item => item.message === message)?.ref ?? '';

    await fixture.cli(route.answer, [
      ...['workflow', 'answer', '--ref', refOf('Keep the flag?'), '--recommended'],
    ]);
    expect(queuedStarts()).toEqual([]);
    const last = ['workflow', 'answer', '--ref', refOf('Rename it?'), '--choose', 'drop'];
    await fixture.cli(route.answer, [...last, '--as', 'reviewer']);
    await fixture.cli(route.answer, [...last, '--as', 'reviewer']);
    // The settling answer handed the stage off once; the repeated one changed nothing.
    expect(queuedStarts()).toHaveLength(1);
    await fixture.settle();
    const runs = completedRuns(fixture, 2);
    expect(runs.map(run => run.workflow_name)).toEqual(['ask-plan', 'build-answers']);
    const values = (
      JSON.parse(runs[1]?.metadata ?? '{}') as { inputs_values?: Record<string, unknown> }
    ).inputs_values;
    expect(values).toMatchObject({
      issue: 'Fix the login page',
      progress: 'half planned',
      decisions: [
        { question: 'Keep the flag?', closedAs: 'answered', answer: { decision: 'keep' } },
        {
          question: 'Rename it?',
          closedAs: 'answered',
          answer: { decision: 'drop' },
          by: { declared: 'reviewer' },
          via: 'cli',
        },
      ],
    });

    const read = itemReadSchema.parse(
      JSON.parse(
        await fixture.cli(route.item, [
          'item',
          'get',
          '--project',
          PROJECT,
          '--item',
          'issue-1',
          '--json',
        ])
      )
    );
    expect(read.runs.map(run => run.cause)).toEqual([
      { kind: 'operator_start' },
      { kind: 'asks_settled', runId: runs[0]?.id },
    ]);
    // The human view names the asking run on the started run's line.
    const startedLine = (
      await fixture.cli(route.item, ['item', 'get', '--project', PROJECT, '--item', 'issue-1'])
    )
      .split('\n')
      .find(line => line.includes(runs[1]?.id.slice(0, 8) ?? '-'));
    expect(startedLine).toContain(runs[0]?.id.slice(0, 8));
  });

  test('the started stage finds each answer by its name, also after the questions were reworded', async () => {
    const fixture = await makeFixture(track, 'asks-named');
    const { inputs, ...settled } = ASKS_SETTLED.asksSettled;
    fixture.bind(
      'build-after-answers',
      { asksSettled: { ...settled, workflowName: 'ask-named', inputs } },
      { workflowName: 'build-answers' }
    );
    /** Leave the two named asks with these questions, answer both, and read the started stage's input. */
    const answersFor = async (questions: { route: string; scope: string }, runCount: number) => {
      const asks = Object.entries(questions).map(([name, question]) => ({
        name,
        question,
        context: 'The issue reads two ways.',
        recommendation: null,
        artifacts: [],
      }));
      writeFileSync(
        join(fixture.projectRoot, '.archon', 'workflows', 'ask-named.yaml'),
        `name: ask-named
description: Plan an item, asking what it cannot decide.
mutates_checkout: false
inputs:
  issue: { required: true }
returns:
  node: decide
  asks: asks
  names: [route, scope]
  options:
    - { id: keep, does: Keep it., cost: More to maintain. }
    - { id: drop, does: Drop it., cost: Configs break. }
  other: false
nodes:
  - id: decide
    bash: |
      echo '${JSON.stringify({ summary: 'half planned', asks })}'
    output_format:
      type: object
      properties:
        summary: { type: string }
      required: [summary]
`
      );
      await fixture.cli(route.run, [
        ...runOf('ask-named'),
        ...['--item', 'issue-1', '--input', 'issue=Fix the login page'],
      ]);
      await fixture.settle();
      const items = await openAsks(fixture);
      for (const [question, choice] of [
        [questions.scope, 'drop'],
        [questions.route, 'keep'],
      ]) {
        const ref = items.find(item => item.message === question)?.ref ?? '';
        await fixture.cli(route.answer, [
          ...['workflow', 'answer', '--ref', ref, '--choose', choice ?? ''],
        ]);
      }
      await fixture.settle();
      const started = completedRuns(fixture, runCount).at(-1);
      expect(started?.workflow_name).toBe('build-answers');
      const { inputs_values } = JSON.parse(started?.metadata ?? '{}') as {
        inputs_values: {
          decisions: { name?: string; question: string; option: { id: string } | null }[];
        };
      };
      return (name: string) => inputs_values.decisions.find(entry => entry.name === name);
    };

    for (const [questions, runCount] of [
      [{ route: 'Keep the flag?', scope: 'Rename it?' }, 2],
      [{ route: 'Does the flag stay?', scope: 'Is a new name in scope?' }, 4],
    ] as const) {
      const answerTo = await answersFor(questions, runCount);
      expect(answerTo('route')).toMatchObject({
        question: questions.route,
        option: { id: 'keep' },
      });
      expect(answerTo('scope')).toMatchObject({
        question: questions.scope,
        option: { id: 'drop' },
      });
    }
  });

  test('a settlement recorded by a process that does not prepare it is shown waiting, and the next wake pass starts it once', async () => {
    const fixture = await makeFixture(track, 'asks-recorded-elsewhere');
    fixture.bind('build-after-answers', ASKS_SETTLED, { workflowName: 'build-answers' });
    await askPlan(fixture);
    const refs = (await openAsks(fixture)).map(item => item.ref);
    // Records both answers through the store every surface shares, as the server does for an
    // answer on a host it does not serve, or a CLI that dies right after its commit: nothing
    // follows the commit.
    await fixture.outside(async () => {
      const { createWorkflowStore } = await import('@archon/core/workflows/store-adapter');
      const { attentionQueueSource } = await import('@archon/core/operations/attention-queue');
      const { answerAttentionItem } = await import('@archon/core/operations/attention-items');
      const notUsed = async (): Promise<never> => {
        throw new Error('not used for an ask');
      };
      const deps = {
        queue: attentionQueueSource(createWorkflowStore(), {
          findLatestByCodebaseAndWorkingPath: async () => null,
          listActive: async () => [],
        }),
        operations: {
          answerWorkflow: notUsed,
          respondToWorkflow: notUsed,
          assertRunActionAllowed: async () => undefined,
        },
      };
      for (const ref of refs)
        await answerAttentionItem(
          deps,
          ref,
          { recommended: true },
          { kind: 'operator', declared: 'reviewer' },
          'api'
        );
    });
    const pending = () =>
      fixture.rows<{ host_id: string }>(
        "SELECT host_id FROM remote_agent_start_receipt_bindings WHERE preparation_status = 'pending'"
      );
    expect(pending()).toEqual([{ host_id: HOST }]);
    expect(queuedStarts()).toEqual([]);
    expect(fixture.rows<RunRow>(RUNS_SQL).map(run => run.workflow_name)).toEqual(['ask-plan']);

    // Until a pass admits it, the item read names the start and what will admit it.
    const text = await fixture.cli(route.item, [
      'item',
      'get',
      '--project',
      PROJECT,
      '--item',
      'issue-1',
    ]);
    expect(text).toContain(`waits to be prepared on host ${HOST}`);
    expect(text).toContain('wake watcher');
    expect(text).toContain(`archon trigger drain --host ${HOST}`);
    // The settled asks closed with no next run yet, but the start that waits to be prepared
    // holds the asking run's stop back: attention lists no stop for the item.
    expect(
      (await openAsks(fixture)).filter(item => item.kind === 'stopped').map(item => item.ref)
    ).toEqual([]);

    await fixture.cli(route.wake, ['workflow', 'wake']);
    await fixture.cli(route.wake, ['workflow', 'wake']);
    // Two passes, one start.
    expect(queuedStarts()).toHaveLength(1);
    await fixture.settle();
    expect(completedRuns(fixture, 2).map(run => run.workflow_name)).toEqual([
      'ask-plan',
      'build-answers',
    ]);
    expect(pending()).toEqual([]);
  });

  test('an answer whose bound stage cannot be prepared succeeds and reports the stage as not started', async () => {
    const fixture = await makeFixture(track, 'asks-unprepared');
    fixture.bind('build-after-answers', ASKS_SETTLED, { workflowName: 'build-answers' });
    await askPlan(fixture);
    const items = await openAsks(fixture);
    // The stage the binding names is gone by the time the asks are answered.
    rmSync(join(fixture.projectRoot, '.archon', 'workflows', 'build-answers.yaml'));
    await fixture.cli(route.answer, [
      ...['workflow', 'answer', '--ref', items[0]?.ref ?? '', '--recommended'],
    ]);
    const last = answerAttentionItemResultSchema.parse(
      JSON.parse(
        await fixture.cli(route.answer, [
          ...['workflow', 'answer', '--ref', items[1]?.ref ?? '', '--recommended', '--json'],
        ])
      )
    );
    if (last.answered !== 'ask') throw new Error('expected an ask answered');
    expect(last.settled).toBe(true);
    // The settlement wrote the start, and its one binding could not be prepared.
    expect(last.starts).toEqual([
      expect.objectContaining({
        outcome: 'matched',
        bindings: [
          expect.objectContaining({ bindingId: 'build-after-answers', status: 'rejected' }),
        ],
      }),
    ]);
    expect(queuedStarts()).toEqual([]);
    expect(fixture.rows<RunRow>(RUNS_SQL).map(run => run.workflow_name)).toEqual(['ask-plan']);
    // The asking run declares no outcome; the refused start still stops the item on it.
    const read = itemReadSchema.parse(
      JSON.parse(
        await fixture.cli(route.item, [
          'item',
          'get',
          '--project',
          PROJECT,
          '--item',
          'issue-1',
          '--json',
        ])
      )
    );
    const attention = JSON.parse(
      await fixture.cli(route.attention, ['workflow', 'attention', '--all', '--json'])
    ) as { items: { kind: string }[] };
    for (const queue of [read.questions, attention.items])
      expect(queue.filter(item => item.kind === 'stopped')).toEqual([
        expect.objectContaining({
          stoppedIn: expect.objectContaining({ workflow: 'ask-plan', outcome: null }),
          refused: [
            expect.objectContaining({
              bindingId: 'build-after-answers',
              workflow: 'build-answers',
            }),
          ],
        }),
      ]);
  });

  test('a rule that reads an input the asking workflow does not declare starts nothing until it is corrected, and the ask is answered', async () => {
    const fixture = await makeFixture(track, 'asks-mistyped');
    const bind = (input: string) =>
      fixture.bind(
        'repair-after-answers',
        {
          asksSettled: {
            workflowName: 'ask-plan',
            settled: 'answered',
            inputs: { issue: { input } },
          },
        },
        { workflowName: 'repair' }
      );
    const askAndAnswer = async () => {
      await askPlan(fixture);
      for (const { ref } of (await openAsks(fixture)).filter(item => item.kind === 'ask'))
        await fixture.cli(route.answer, ['workflow', 'answer', '--ref', ref, '--recommended']);
      await fixture.settle();
    };
    bind('isue');
    await askAndAnswer();
    expect((await openAsks(fixture)).filter(item => item.kind === 'ask')).toEqual([]);
    expect(completedRuns(fixture, 1).map(run => run.workflow_name)).toEqual(['ask-plan']);
    const attention = await fixture.cli(route.attention, ['workflow', 'attention', '--all']);
    expect(attention).toContain("input 'issue' reads 'isue', which 'ask-plan' does not declare");
    expect(attention).toContain('repair-after-answers.json');

    bind('issue');
    await askAndAnswer();
    const started = completedRuns(fixture, 3).at(-1);
    expect(started?.workflow_name).toBe('repair');
    expect(JSON.parse(started?.metadata ?? '{}')).toMatchObject({
      inputs: { issue: 'Fix the login page' },
    });
  });

  test('trigger check reports a binding on a workflow with no asks, not one that starts its own', async () => {
    const fixture = await makeFixture(track, 'asks-check');
    fixture.bind('no-asks', {
      asksSettled: {
        workflowName: 'stage-a',
        settled: 'any',
        inputs: { plan: { input: 'plan' }, issue: { input: 'issue' } },
      },
    });
    fixture.bind(
      'again',
      {
        asksSettled: {
          workflowName: 'ask-plan',
          settled: 'answered',
          inputs: { issue: { input: 'issue' } },
        },
      },
      { workflowName: 'ask-plan' }
    );
    const checked = await fixture.attempt(route.trigger, ['trigger', 'check']);
    expect(checked.exitCode).not.toBe(0);
    const problems = new Map(
      (
        JSON.parse(checked.stdout) as { asksSettled: { file: string; problems: string[] }[] }
      ).asksSettled.map(entry => [basename(entry.file, '.json'), entry.problems])
    );
    expect(problems.get('no-asks')).toEqual(["workflow 'stage-a' declares no returns.asks"]);
    expect(problems.get('again')).toEqual([]);
  });
});
