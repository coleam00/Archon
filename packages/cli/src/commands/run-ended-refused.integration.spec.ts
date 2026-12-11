// @archon-test-isolated
/**
 * A start a run's end caused that is refused before launch stops its item on that run, in
 * the item read and attention, until a later run on the item: real SQLite, every command
 * and every start it hands off run in this process.
 */
import { describe, expect, test } from 'bun:test';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, sep } from 'node:path';
import { trackTempRoots } from '@archon/paths/test-utils';
import { itemReadSchema } from '@archon/workflows/item-read';
import { readSubrunMetadata } from '@archon/workflows/schemas/run-metadata';
import { type CliRoute, route } from '../test-support/cli-route';
import { queuedStarts } from '../test-support/in-process-executor';
import {
  makeFixture,
  RUN_ENDED,
  type RunRow,
  RUNS_SQL,
  runOn,
  STAGE_A,
  STAGE_B,
} from '../test-support/run-ended-fixture';

const track = trackTempRoots();

// An AI stage whose only prompt is skipped, so it needs a provider to start and never calls one.
const STAGE_AI = `name: stage-ai
description: Judge what stage A planned.
mutates_checkout: false
inputs:
  plan: { required: true }
  issue: { required: true }
nodes:
  - id: gate
    bash: echo no
  - id: judge
    depends_on: [gate]
    when: "$gate.output == 'yes'"
    prompt: Judge the plan.
`;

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

/** A fixture with the AI stage and a CLI on a home with no default provider. */
async function noProviderFixture(label: string) {
  const fixture = await makeFixture(track, label);
  writeFileSync(join(fixture.projectRoot, '.archon', 'workflows', 'stage-ai.yaml'), STAGE_AI);
  // A Claude key that passes the credential check and reaches nothing: the stage's only
  // prompt is skipped by its `when:`, so no provider is called.
  const claude = {
    CLAUDE_CONFIG_DIR: join(fixture.root, 'claude-config'),
    ANTHROPIC_API_KEY: 'fixture-key',
    ANTHROPIC_BASE_URL: 'http://127.0.0.1:9',
    CLAUDE_API_KEY: '',
    CLAUDE_CODE_OAUTH_TOKEN: '',
    ANTHROPIC_AUTH_TOKEN: '',
    CLAUDE_CODE_USE_BEDROCK: '0',
    CLAUDE_CODE_USE_VERTEX: '0',
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
  };
  mkdirSync(claude.CLAUDE_CONFIG_DIR);
  const cli = (cliRoute: CliRoute, args: string[]) => fixture.cli(cliRoute, args, claude);
  const attempt = (cliRoute: CliRoute, args: string[]) => fixture.attempt(cliRoute, args, claude);
  const attention = async () =>
    (
      JSON.parse(await cli(route.attention, ['workflow', 'attention', '--all', '--json'])) as {
        items: {
          kind: string;
          ref: string;
          item?: { key: string };
          stoppedIn?: { runId: string };
          refused?: { workflow: string; reason: string }[];
        }[];
      }
    ).items;
  return { fixture, cli, attempt, attention };
}

describe('a start refused before launch', () => {
  test('stops its item on the run whose end caused it, in the item read and attention, until a later run on the item', async () => {
    const { fixture, cli } = await noProviderFixture('no-provider');
    fixture.bind('judge-after-plan', RUN_ENDED, { workflowName: 'stage-ai' });
    const run = (workflow: string) => cli(route.run, runOn(workflow, 'issue-1'));
    const stopped = async () => {
      const read = itemReadSchema.parse(
        JSON.parse(await cli(route.runs, ['workflow', 'runs', '--item', 'issue-1', '--json']))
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

    const output = await run('stage-a');
    const [planned] = fixture.rows<RunRow>(RUNS_SQL);
    const before = await stopped();
    expect(before.onItem).toEqual([
      expect.objectContaining({
        item: expect.objectContaining({ key: 'issue-1' }),
        stoppedIn: { runId: planned?.id, workflow: 'stage-a', outcome: 'planned' },
        refused: [
          {
            receiptId: expect.any(String),
            bindingId: 'judge-after-plan',
            workflow: 'stage-ai',
            reason: 'no_default_provider',
            refusedAt: expect.any(String),
          },
        ],
      }),
    ]);
    const [refusal] = before.onItem[0]?.refused ?? [];
    expect(before.onItem[0]?.pausedAt).toBe(refusal?.refusedAt);
    expect(before.inAttention.map(item => item.ref)).toEqual(before.onItem.map(item => item.ref));
    // Every text view names the refused start and the remedy: the stage that caused it, the
    // run view `trigger fire` points to, the item read and attention.
    const texts = [
      output,
      await cli(route.get, ['workflow', 'get', planned?.id ?? '']),
      await cli(route.runs, ['workflow', 'runs', '--item', 'issue-1']),
      await cli(route.attention, ['workflow', 'attention']),
    ];
    for (const text of texts)
      for (const fact of [
        'judge-after-plan',
        'stage-ai',
        refusal?.receiptId,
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
    const run = (workflow: string) => fixture.cli(route.run, runOn(workflow, 'issue-1'));
    const stoppedOnItem = async () =>
      itemReadSchema
        .parse(
          JSON.parse(
            await fixture.cli(route.runs, ['workflow', 'runs', '--item', 'issue-1', '--json'])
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

  test('is recorded on a run that also left an ask, and stops its item once the ask is answered', async () => {
    const { fixture, cli, attention } = await noProviderFixture('no-provider-asks');
    writeFileSync(join(fixture.projectRoot, '.archon', 'workflows', 'plan-asks.yaml'), PLAN_ASKS);
    fixture.bind(
      'judge-after-plan',
      { runEnded: { ...RUN_ENDED.runEnded, workflowName: 'plan-asks' } },
      { workflowName: 'stage-ai' }
    );
    const output = await cli(route.run, runOn('plan-asks', 'issue-1'));
    const [planned] = fixture.rows<RunRow>(RUNS_SQL);
    const [receipt] = fixture.rows<{ receipt_id: string }>(
      "SELECT receipt_id FROM remote_agent_start_receipt_bindings WHERE preparation_status = 'rejected'"
    );
    // The stage says what it did not start; the item waits on its ask first.
    expect(output).toContain(receipt?.receipt_id ?? 'a receipt');
    const asked = await attention();
    expect(asked.map(item => item.kind)).toEqual(['attention']);

    await cli(route.answer, ['workflow', 'answer', '--ref', asked[0]?.ref ?? '', '--recommended']);
    expect(await attention()).toEqual([
      expect.objectContaining({
        kind: 'stopped',
        stoppedIn: expect.objectContaining({ runId: planned?.id }),
        refused: [expect.objectContaining({ workflow: 'stage-ai', reason: 'no_default_provider' })],
      }),
    ]);
  });

  test('is recorded on the run whose end caused a start on a linked item', async () => {
    const { fixture, cli, attention } = await noProviderFixture('no-provider-linked');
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
    // A link names items of a registered project, and the first run registers it.
    await cli(route.run, [
      ...['workflow', 'run', 'stage-b', '--no-worktree'],
      ...['--input', 'plan=p', '--input', 'issue=i'],
    ]);
    await cli(route.link, [
      ...['workflow', 'link', '--item', 'm1', '--kind', 'part_of', '--to', 'order-1'],
    ]);
    await cli(route.run, runOn('stage-a', 'm1', 'm1'));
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
      JSON.parse(await cli(route.runs, ['workflow', 'runs', '--item', 'order-1', '--json']))
    );
    expect(order.standing.state).toBe('stopped');
    const onOrder = listed.find(entry => entry.kind === 'refused_start');
    expect(order.questions.map(question => question.ref)).toEqual([String(onOrder?.ref)]);
  });

  test('a linked start whose inputs do not map is listed on the item it was for', async () => {
    const { fixture, cli, attention } = await noProviderFixture('unmapped-linked');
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
    await cli(route.run, [
      ...['workflow', 'run', 'stage-b', '--no-worktree'],
      ...['--input', 'plan=p', '--input', 'issue=i'],
    ]);
    await cli(route.link, [
      ...['workflow', 'link', '--item', 'm1', '--kind', 'part_of', '--to', 'order-1'],
    ]);
    await cli(route.run, runOn('stage-a', 'm1', 'm1'));
    const member = fixture.rows<RunRow>(RUNS_SQL).find(run => run.workflow_name === 'stage-a');
    const onOrder = (await attention()).find(entry => entry.kind === 'refused_start');
    expect(onOrder).toMatchObject({
      item: { key: 'order-1' },
      start: {
        workflow: 'stage-ai',
        reason: 'inputs_unmapped',
        causedBy: { runId: member?.id, workflow: 'stage-a' },
      },
    });
    const order = itemReadSchema.parse(
      JSON.parse(await cli(route.runs, ['workflow', 'runs', '--item', 'order-1', '--json']))
    );
    expect(order.standing.state).toBe('stopped');
    expect(order.questions.map(question => question.ref)).toEqual([String(onOrder?.ref)]);
  });
});

describe('a fire refused before launch, retried', () => {
  test('is refused again while no provider is set, then starts with its recorded inputs', async () => {
    const { fixture, cli, attempt, attention } = await noProviderFixture('fire-retry');
    const config = fixture.fireConfig(
      'judge-by-hand',
      'stage-ai',
      'stage-ai',
      undefined,
      undefined,
      true
    );
    await attempt(route.trigger, [
      ...['trigger', 'fire', '--binding', config, '--item', 'issue-9'],
      ...['--input', 'plan=p9', '--input', 'issue=i9'],
    ]);
    const receipts = () =>
      fixture.rows<{ id: string; retries: string | null; status: string; refusal: string | null }>(
        `SELECT r.id, r.retries_receipt_id AS retries, b.preparation_status AS status, b.refusal
           FROM remote_agent_start_receipts r
           JOIN remote_agent_start_receipt_bindings b ON b.receipt_id = r.id ORDER BY r.rowid`
      );
    const [fired] = receipts();
    expect(fired).toMatchObject({ retries: null, status: 'rejected' });
    expect(fired?.refusal).toContain('no_default_provider');
    // Attention offers the retry: the fire recorded the start it would have made.
    const listed = (await attention()).find(item => item.kind === 'refused_start');
    expect(listed).toMatchObject({ start: { retryable: true } });
    expect(await cli(route.attention, ['workflow', 'attention'])).toContain(
      `archon trigger retry --receipt ${fired?.id ?? ''}`
    );

    // Still no provider: refused again with the current reason, on a receipt of its own.
    const again = await attempt(route.retry, ['trigger', 'retry', '--receipt', fired?.id ?? '']);
    expect(again.exitCode, again.stderr).toBe(2);
    expect(again.stderr).toContain('The retry was refused again');
    const second = receipts()[1];
    expect(second).toMatchObject({ retries: fired?.id, status: 'rejected' });
    expect(second?.refusal).toContain('no_default_provider');
    expect(receipts()[0]).toEqual(fired);

    // Fixed: the retry starts the stage with the inputs the fire recorded.
    await cli(route.ai, ['ai', 'default', 'claude']);
    const fixed = await attempt(route.retry, [
      ...['trigger', 'retry', '--receipt', second?.id ?? '', '--json'],
    ]);
    expect(fixed.exitCode, fixed.stderr).toBe(0);
    expect(JSON.parse(fixed.stdout)).toMatchObject({
      ok: true,
      retries: second?.id,
      snapshot: true,
      start: { bindings: [{ workflow: 'stage-ai', status: 'complete' }] },
    });
    // Executed as its detached executor would be, with the provider's credential.
    const [queued] = queuedStarts();
    expect(queuedStarts()).toHaveLength(1);
    const executed = await attempt(route.trigger, [
      ...['trigger', 'execute', queued?.requestId ?? '', '--host', queued?.hostId ?? ''],
    ]);
    expect(executed.exitCode, executed.stderr).toBe(0);
    const [run] = fixture.rows<RunRow>(RUNS_SQL);
    expect(run).toMatchObject({ workflow_name: 'stage-ai', status: 'completed' });
    expect(readSubrunMetadata(JSON.parse(run?.metadata ?? '{}')).inputs).toEqual({
      plan: 'p9',
      issue: 'i9',
    });
    expect(receipts()[2]).toMatchObject({ retries: second?.id, status: 'complete' });
  });
});
