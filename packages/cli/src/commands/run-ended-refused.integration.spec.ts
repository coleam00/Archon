// @archon-test-isolated
/**
 * A start a run's end caused that is refused before launch stops its item on that run, in
 * the item read and attention, until a run of the refused workflow on the item: real SQLite, every
 * command and every start it hands off run in this process.
 */
import { describe, expect, test } from 'bun:test';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, sep } from 'node:path';
import { trackTempRoots } from '@archon/paths/test-utils';
import { itemReadSchema } from '@archon/workflows/item-read';
import { route } from '../test-support/cli-route';
import {
  makeFixture,
  noProviderFixture,
  PROJECT,
  RUN_ENDED,
  type RunRow,
  RUNS_SQL,
  runOf,
  runOn,
  STAGE_A,
  STAGE_B,
} from '../test-support/run-ended-fixture';
import { startIdOf } from '../test-support/start-id';

const track = trackTempRoots();

const failing = [...runOf('breaks'), '--item', 'issue-1', '--input', 'issue=i1'];
const REFUSED_SQL =
  "SELECT start_id FROM remote_agent_start_receipt_bindings WHERE preparation_status = 'rejected'";

// Plans an item and asks one question in the same end.
const PLAN_ASKS = `name: plan-asks
description: Plan an item and ask what it cannot decide.
mutates_checkout: false
inputs:
  plan: { required: true }
  issue: { required: true }
returns: { node: decide, outcome: outcome, asks: asks }
nodes:
  - id: decide
    bash: |
      echo '${JSON.stringify({
        outcome: 'planned',
        plan: 'planned',
        asks: [
          {
            question: 'Keep the flag?',
            context: 'The issue reads two ways.',
            options: [
              { id: 'keep', does: 'Keep it.', cost: 'More to maintain.' },
              { id: 'drop', does: 'Drop it.', cost: 'Configs break.' },
            ],
            recommendation: { option: 'keep', why: 'Nothing needs it gone.' },
            artifacts: [],
          },
        ],
      })}'
    output_format:
      type: object
      properties:
        outcome: { type: string, enum: [planned] }
        plan: { type: string }
      required: [outcome, plan]
`;

// Fails on every run, so its `run_failed` rules fire.
const BREAKS = `name: breaks
description: Fail.
mutates_checkout: false
inputs:
  issue: { required: true }
nodes:
  - id: work
    bash: exit 1
`;

/** What `workflow get` says of the run itself: what stopped around it lists a replaced refusal too. */
const ofItself = (view: string): string => view.split('Beside it:')[0] ?? '';

describe('a start refused before launch', () => {
  test('stops its item on the run whose end caused it, in the item read and attention, until a run of the refused workflow on the item', async () => {
    const { fixture, cli, settle } = await noProviderFixture(track, 'no-provider');
    fixture.bind('judge-after-plan', RUN_ENDED, { workflowName: 'stage-ai' });
    const run = async (workflow: string) => {
      await cli(route.run, runOn(workflow, 'issue-1'));
      await settle();
    };
    const stopped = async () => {
      const read = itemReadSchema.parse(
        JSON.parse(
          await cli(route.item, [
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
        await cli(route.attention, ['workflow', 'attention', '--json'])
      ) as {
        items: { kind: string; ref: string }[];
      };
      return {
        onItem: read.questions.flatMap(question => (question.kind === 'stopped' ? [question] : [])),
        inAttention: attention.items.filter(item => item.kind === 'stopped'),
      };
    };

    await run('stage-a');
    const [planned] = fixture.rows<RunRow>(RUNS_SQL);
    const before = await stopped();
    expect(before.onItem).toEqual([
      expect.objectContaining({
        item: expect.objectContaining({ key: 'issue-1' }),
        stoppedIn: { runId: planned?.id, workflow: 'stage-a', outcome: 'planned' },
        refused: [
          {
            startId: expect.any(String),
            receiptId: expect.any(String),
            bindingId: 'judge-after-plan',
            workflow: 'stage-ai',
            reason: 'no_default_provider',
            refusedAt: expect.any(String),
            retryable: true,
          },
        ],
      }),
    ]);
    const [refusal] = before.onItem[0]?.refused ?? [];
    expect(before.onItem[0]?.pausedAt).toBe(refusal?.refusedAt);
    // The view of the stage that caused it offers the command that starts it again.
    const view = await cli(route.get, ['workflow', 'get', planned?.id ?? '']);
    expect(view).toContain(`archon start retry --start ${startIdOf(fixture, refusal?.receiptId)}`);
    expect(before.inAttention.map(item => item.ref)).toEqual(before.onItem.map(item => item.ref));
    // Every text view names the refused start and the remedy: the view of the stage that
    // caused it, the item read and attention.
    const texts = [
      view,
      await cli(route.item, ['item', 'get', '--project', PROJECT, '--item', 'issue-1']),
      await cli(route.attention, ['workflow', 'attention']),
    ];
    for (const text of texts)
      for (const fact of [
        'judge-after-plan',
        'stage-ai',
        startIdOf(fixture, refusal?.receiptId),
        refusal?.refusedAt,
        'archon ai default',
      ])
        expect(text).toContain(fact ?? 'a recorded fact');

    await cli(route.ai, ['ai', 'default', 'claude']);
    await run('stage-ai');
    // The later run closes that stop. It declares no outcome and starts nothing, so it stops
    // the item itself, with nothing refused.
    const after = await stopped();
    expect(after.onItem.map(item => [item.stoppedIn.workflow, item.refused])).toEqual([
      ['stage-ai', undefined],
    ]);
  });

  test('for a pack file setting the started stage reads that names no file, naming the setting and path, until the file is restored', async () => {
    const fixture = await makeFixture(track, 'file-setting');
    const pack = join(fixture.projectRoot, '.archon', 'workflows', 'chain');
    // chain-plan reads no setting; chain-build reads `policy` from its environment.
    for (const [name, body] of [
      ['chain-plan', STAGE_A.replace('name: stage-a', 'name: chain-plan')],
      [
        'chain-build',
        STAGE_B.replace('name: stage-b', 'name: chain-build').replace(
          'echo "building $INPUTS_PLAN"',
          'cat "$INPUTS_POLICY"'
        ),
      ],
    ] as const) {
      mkdirSync(join(pack, name), { recursive: true });
      writeFileSync(join(pack, name, `${name}.yaml`), body);
    }
    mkdirSync(join(pack, '.pack'), { recursive: true });
    writeFileSync(join(pack, '.pack', 'pack.yaml'), 'inputs:\n  policy:\n    file: true\n');
    mkdirSync(join(fixture.projectRoot, '.archon', 'packs'), { recursive: true });
    writeFileSync(
      join(fixture.projectRoot, '.archon', 'packs', 'chain.yaml'),
      'settings:\n  policy: docs/policy.md\n'
    );
    fixture.bind(
      'build-after-plan',
      { runEnded: { ...RUN_ENDED.runEnded, workflowName: 'chain-plan' } },
      { workflowName: 'chain-build' }
    );
    const run = async (workflow: string) => {
      await fixture.cli(route.run, runOn(workflow, 'issue-1'));
      await fixture.settle();
    };
    const stoppedOnItem = async () =>
      itemReadSchema
        .parse(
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
        )
        .questions.flatMap(question => (question.kind === 'stopped' ? [question] : []));
    const policy = join(fixture.projectRoot, 'docs', 'policy.md');
    // The path as the engine reports it: joined as the value is written, not normalized, so
    // `docs/policy.md` keeps its `/` on Windows.
    const reported = `${fixture.projectRoot}${sep}docs/policy.md`;

    // The stage that does not read the setting runs; the one its end starts is refused.
    await run('chain-plan');
    expect(fixture.rows<RunRow>(RUNS_SQL).map(row => [row.workflow_name, row.status])).toEqual([
      ['chain-plan', 'completed'],
    ]);
    expect((await stoppedOnItem()).map(item => item.refused)).toEqual([
      [
        expect.objectContaining({
          workflow: 'chain-build',
          reason: 'file_setting_missing',
          fileSetting: { setting: 'policy', path: reported, origin: 'project' },
        }),
      ],
    ]);
    const attention = await fixture.cli(route.attention, ['workflow', 'attention']);
    for (const fact of ["'policy'", reported]) expect(attention).toContain(fact);

    // Restored, the stage that reads it starts and runs.
    mkdirSync(join(fixture.projectRoot, 'docs'));
    writeFileSync(policy, 'ask before every merge\n');
    await run('chain-build');
    expect(fixture.rows<RunRow>(RUNS_SQL).map(row => [row.workflow_name, row.status])).toEqual([
      ['chain-plan', 'completed'],
      ['chain-build', 'completed'],
    ]);
    // The refused start's stop is closed; the run that declares no outcome stops the item.
    expect((await stoppedOnItem()).map(item => [item.stoppedIn.workflow, item.refused])).toEqual([
      ['chain-build', undefined],
    ]);
  });

  test('that a failure caused shows on the failed run, and in attention once, until a run of its workflow replaces it', async () => {
    const fixture = await makeFixture(track, 'failed-unmapped');
    writeFileSync(join(fixture.projectRoot, '.archon', 'workflows', 'breaks.yaml'), BREAKS);
    fixture.bind(
      'repair-after-failure',
      { runFailed: { workflowName: 'breaks', inputs: { issue: { input: 'isue' } } } },
      { workflowName: 'repair' }
    );
    await fixture.cli(route.run, failing);
    await fixture.settleOutputs();
    const [failed] = fixture.rows<RunRow>(RUNS_SQL);
    expect(failed?.status).toBe('failed');
    const view = () => fixture.cli(route.get, ['workflow', 'get', failed?.id ?? '']);
    const [refused] = fixture.rows<{ start_id: string }>(REFUSED_SQL);
    const before = await view();
    for (const fact of ["'isue'", 'archon trigger add', refused?.start_id ?? 'a start'])
      expect(before).toContain(fact);
    const attention = await fixture.cli(route.attention, [
      ...['workflow', 'attention', '--all', '--json'],
    ]);
    expect(attention.match(/"reason":\s*"inputs_unmapped"/g)).toHaveLength(1);

    await fixture.cli(route.run, [...runOf('repair'), '--item', 'issue-1']);
    await fixture.settle();
    expect(ofItself(await view())).not.toContain(refused?.start_id ?? 'a start');
  });

  test('at its limit after a failure shows once on the failed run and in attention, until a run of its workflow replaces it', async () => {
    const fixture = await makeFixture(track, 'failed-limit');
    writeFileSync(join(fixture.projectRoot, '.archon', 'workflows', 'breaks.yaml'), BREAKS);
    fixture.bind(
      'repair-after-failure',
      { runFailed: { workflowName: 'breaks' } },
      { workflowName: 'repair' },
      { limit: { name: 'repairs', starts: 1 } }
    );
    for (let failure = 0; failure < 2; failure++) {
      await fixture.cli(route.run, failing);
      await fixture.settleOutputs();
    }
    const failed = fixture.rows<RunRow>(RUNS_SQL).filter(run => run.status === 'failed');
    expect(failed).toHaveLength(2);
    const startId = fixture.rows<{ start_id: string }>(REFUSED_SQL)[0]?.start_id ?? 'a start';
    const view = () => fixture.cli(route.get, ['workflow', 'get', failed[1]?.id ?? '']);
    const attention = await fixture.cli(route.attention, ['workflow', 'attention', '--all']);
    for (const text of [await view(), attention]) {
      for (const fact of ["'repairs'", startId, '--grant']) expect(text).toContain(fact);
      // The retry names the start too, so the refusal is counted by its inspection.
      expect(text.split(`archon start inspect ${startId}`)).toHaveLength(2);
    }

    await fixture.cli(route.run, [...runOf('repair'), '--item', 'issue-1']);
    await fixture.settle();
    expect(ofItself(await view())).not.toContain(startId);
  });

  test('is recorded on a run that also left an ask, and stops its item once the ask is answered', async () => {
    const { fixture, cli, settle, attention } = await noProviderFixture(track, 'no-provider-asks');
    writeFileSync(join(fixture.projectRoot, '.archon', 'workflows', 'plan-asks.yaml'), PLAN_ASKS);
    fixture.bind(
      'judge-after-plan',
      { runEnded: { ...RUN_ENDED.runEnded, workflowName: 'plan-asks' } },
      { workflowName: 'stage-ai' }
    );
    await cli(route.run, runOn('plan-asks', 'issue-1'));
    await settle();
    const [planned] = fixture.rows<RunRow>(RUNS_SQL);
    const [receipt] = fixture.rows<{ start_id: string }>(REFUSED_SQL);
    // The stage's view says what it did not start; attention lists it beside the ask.
    expect(await cli(route.get, ['workflow', 'get', planned?.id ?? ''])).toContain(
      receipt?.start_id ?? 'a start'
    );
    const asked = await attention();
    expect(asked.map(item => item.kind).sort()).toEqual(['ask', 'refused_start']);

    const open = asked.find(item => item.kind === 'ask');
    await cli(route.answer, ['workflow', 'answer', '--ref', open?.ref ?? '', '--recommended']);
    expect(await attention()).toEqual([
      expect.objectContaining({
        kind: 'stopped',
        stoppedIn: expect.objectContaining({ runId: planned?.id }),
        refused: [expect.objectContaining({ workflow: 'stage-ai', reason: 'no_default_provider' })],
      }),
    ]);
  });

  test('is recorded on the run whose end caused a start on a linked item', async () => {
    const { fixture, cli, settle, attention } = await noProviderFixture(
      track,
      'no-provider-linked'
    );
    fixture.bind(
      'judge-order',
      {
        runEnded: {
          workflowName: 'stage-a',
          outcome: 'planned',
          linked: { kind: 'part_of', holder: 'to' },
          inputs: { plan: { result: '/plan' }, issue: { item: 'key' } },
        },
      },
      { workflowName: 'stage-ai' }
    );
    await cli(route.link, [
      ...[
        'link',
        'record',
        '--project',
        PROJECT,
        '--item',
        'm1',
        '--kind',
        'part_of',
        '--to',
        'order-1',
      ],
    ]);
    await cli(route.run, runOn('stage-a', 'm1', 'm1'));
    await settle();
    const member = fixture.rows<RunRow>(RUNS_SQL).find(run => run.workflow_name === 'stage-a');
    const listed = await attention();
    // The causing run's stop names it, and the linked item lists it, naming that run.
    expect(listed).toHaveLength(2);
    expect(listed).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: 'stopped',
          item: expect.objectContaining({ key: 'm1' }),
          stoppedIn: expect.objectContaining({ runId: member?.id }),
          refused: [
            expect.objectContaining({ workflow: 'stage-ai', reason: 'no_default_provider' }),
          ],
        }),
        expect.objectContaining({
          kind: 'refused_start',
          item: expect.objectContaining({ key: 'order-1' }),
          start: expect.objectContaining({
            reason: 'no_default_provider',
            causedBy: { runId: member?.id, workflow: 'stage-a' },
          }),
        }),
      ])
    );
    // The order goes on in its part, but nothing starts its next stage: it needs someone,
    // and its question is the listed refusal.
    const order = itemReadSchema.parse(
      JSON.parse(
        await cli(route.item, ['item', 'get', '--project', PROJECT, '--item', 'order-1', '--json'])
      )
    );
    expect(order.standing.state).toBe('stopped');
    const onOrder = listed.find(entry => entry.kind === 'refused_start');
    expect(order.questions.map(question => question.ref)).toEqual([String(onOrder?.ref)]);
  });

  test('a linked start whose inputs do not map is listed on the item it was for', async () => {
    const { fixture, cli, attempt, settle, attention } = await noProviderFixture(
      track,
      'unmapped-linked'
    );
    fixture.bind(
      'judge-order',
      {
        runEnded: {
          workflowName: 'stage-a',
          outcome: 'planned',
          linked: { kind: 'part_of', holder: 'to' },
          inputs: { plan: { result: '/plan/not-present' }, issue: { item: 'key' } },
        },
      },
      { workflowName: 'stage-ai' }
    );
    await cli(route.link, [
      ...[
        'link',
        'record',
        '--project',
        PROJECT,
        '--item',
        'm1',
        '--kind',
        'part_of',
        '--to',
        'order-1',
      ],
    ]);
    await cli(route.run, runOn('stage-a', 'm1', 'm1'));
    await settle();
    const member = fixture.rows<RunRow>(RUNS_SQL).find(run => run.workflow_name === 'stage-a');
    const ended = await cli(route.get, ['workflow', 'get', member?.id ?? '']);
    const onOrder = (await attention()).find(entry => entry.kind === 'refused_start');
    expect(onOrder).toMatchObject({
      item: { key: 'order-1' },
      start: {
        workflow: 'stage-ai',
        reason: 'inputs_unmapped',
        causedBy: { runId: member?.id, workflow: 'stage-a' },
        // Refused while its inputs were mapped: no start was recorded, so none is offered.
        retryable: false,
      },
    });
    const [, receiptId] = String(onOrder?.ref).split(':');
    for (const text of [ended, await cli(route.attention, ['workflow', 'attention', '--all'])])
      expect(text).not.toContain('archon start retry --start');
    // Its binding keeps the template intent to place it, so `trigger list` must not read that
    // intent as a recorded start and offer the retry.
    const receipts = JSON.parse(await cli(route.trigger, ['trigger', 'list'])) as {
      id: string;
      refusedBindings: unknown[];
    }[];
    expect(receipts.find(receipt => receipt.id === receiptId)?.refusedBindings).toEqual([
      expect.objectContaining({
        status: 'rejected',
        refusal: expect.objectContaining({ reason: 'inputs_unmapped' }),
        retry: null,
      }),
    ]);
    // The retry agrees with the offer: mapping the same frozen result again refuses again.
    const retried = await attempt(route.retry, [
      ...['start', 'retry', '--start', receiptId ?? '', '--json'],
    ]);
    expect(retried.exitCode, retried.stderr).toBe(2);
    expect(JSON.parse(retried.stdout)).toMatchObject({
      ok: false,
      refusal: { code: 'not_retryable' },
    });
    const order = itemReadSchema.parse(
      JSON.parse(
        await cli(route.item, ['item', 'get', '--project', PROJECT, '--item', 'order-1', '--json'])
      )
    );
    expect(order.standing.state).toBe('stopped');
    expect(order.questions.map(question => question.ref)).toEqual([String(onOrder?.ref)]);
  });
});
