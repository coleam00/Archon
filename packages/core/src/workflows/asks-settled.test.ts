import { describe, expect, test } from 'bun:test';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { trackTempRoots } from '@archon/paths/test-utils';
import type { StoredItemAsk } from '@archon/workflows/schemas/item-ask';
import { asksCheckoutMetadata } from '@archon/workflows/schemas/resource-start';
import { asksResultMetadata } from '@archon/workflows/schemas/run-metadata';
import type { WorkflowRun } from '@archon/workflows/schemas/workflow-run';
import { triggerConfigSchema } from '@archon/workflows/schemas/resource-start';
import { createAsksCheckout, createAsksSettledStarts } from './asks-settled';
import { optionOverlaps } from './on-binding-checks';
import type { RunInputs } from './declared-inputs';
import { readAsksSettledBindings } from './run-ended';

const track = trackTempRoots();

const ITEM = { id: 'item-row', projectKey: 'acme/widgets', key: 'issue-7' };
const PROJECT_CWD = '/srv/widgets';
const RUN_ID = '9b2f6f0e-31a4-4d0c-8f0a-3f6c2f1b7a01';

function storedAsk(position: number, closed: StoredItemAsk['closed']): StoredItemAsk {
  return {
    id: `ask-${String(position)}`,
    itemId: ITEM.id,
    runId: RUN_ID,
    workflowName: 'plan',
    position,
    ask: {
      question: `Question ${String(position)}?`,
      context: 'Two readings.',
      options: [
        { id: 'keep', does: 'Keep it.', cost: 'More to maintain.' },
        { id: 'drop', does: 'Drop it.', cost: 'Configs break.' },
      ],
      recommendation: { option: 'keep', why: 'Nothing needs it gone.' },
      artifacts: [],
    },
    openedAt: '2026-11-16T09:00:00.000Z',
    closed,
  };
}

const act = {
  at: '2026-11-16T10:00:00.000Z',
  via: 'cli' as const,
  by: null,
  byProof: null,
  fromRun: null,
};
// No other ask or ruling on the item; these bindings do not read the item's answers.
const NO_ITEM_ROWS = { events: [], asks: [], rulings: [] };

const SETTLED = [
  storedAsk(0, { as: 'answered', answer: { decision: 'keep', text: '' }, act }),
  storedAsk(1, { as: 'withdrawn', act }),
];

function trigger(
  inputs: Record<string, unknown>,
  cwd = PROJECT_CWD,
  extra: { checkout?: 'asking-run'; option?: string; settled?: string; workflowName?: string } = {},
  stage = 'build'
) {
  return {
    version: 1,
    sourceInstanceId: `${stage}-after-answers`,
    binding: {
      bindingId: stage,
      bindingRevision: null,
      hostId: 'factory-host',
      runAsUserId: 'operator',
      resource: stage,
      overlap: 'queue',
      launch: { cwd, workflowName: stage, inputs: {}, isolation: { kind: 'default' } },
    },
    on: { asksSettled: { workflowName: 'plan', settled: 'answered', inputs, ...extra } },
  };
}

/** One rule each of pack `a`, pack `b` and no pack, on the same workflow. */
function packRules(extra: { option?: string } = {}) {
  const rule = (id: string) => ({ ...trigger({}, PROJECT_CWD, extra, id), sourceInstanceId: id });
  const pack = (key: string) => ({ key, repository: 'github.com/acme/widgets', binding: 'build' });
  return {
    'a.json': { ...rule('a'), pack: pack('a') },
    'b.json': { ...rule('b'), pack: pack('b') },
    'by-hand.json': rule('by-hand'),
  };
}

async function triggersWith(files: Record<string, unknown>): Promise<string> {
  const directory = track(await mkdtemp(join(tmpdir(), 'archon-asks-settled-')));
  for (const [name, value] of Object.entries(files))
    await writeFile(
      join(directory, name),
      typeof value === 'string' ? value : JSON.stringify(value)
    );
  return directory;
}

/** The asking run's inputs: its workflow declares `issue` and `note`, and it was given `issue`. */
const ASKING_INPUTS: RunInputs = {
  run: { workflow_name: 'plan' },
  declaredInputs: ['issue', 'note'],
  inputs: { issue: 'Fix the login page' },
};

async function prepareWith(
  files: Record<string, unknown>,
  runInputsOf: (runId: string) => Promise<RunInputs> = async () => ASKING_INPUTS
) {
  const directory = await triggersWith(files);
  const prepare = createAsksSettledStarts({
    triggersDirectory: () => directory,
    getItem: async id => (id === ITEM.id ? ITEM : null),
    getItemAsk: async id => SETTLED.find(ask => ask.id === id) ?? null,
    runInputsOf,
    projectKeyOf: async cwd => (cwd === PROJECT_CWD ? ITEM.projectKey : 'acme/other'),
    now: () => new Date('2026-11-16T10:00:00.000Z'),
  });
  const settle = await prepare('ask-1');
  // The receipts a settlement writes; what it records on the stop is the settling write's.
  const build =
    settle && ((...read: Parameters<typeof settle>) => settle(...read).receipts.slice());
  return { directory, build };
}

describe('asks-settled starts', () => {
  test('an input that cannot be read writes an unmatched receipt naming the file and input', async () => {
    const { directory, build } = await prepareWith({
      'build.json': trigger({ progress: { result: '/missing' } }),
    });
    const [receipt] =
      build?.(SETTLED, { metadata: asksResultMetadata({ summary: 'x' }) }, NO_ITEM_ROWS) ?? [];
    expect(receipt).toMatchObject({
      outcome: 'unmatched',
      receipt: { deliveryId: RUN_ID, itemKey: ITEM.key },
    });
    expect(receipt?.reason).toContain(join(directory, 'build.json'));
    expect(receipt?.reason).toContain('progress');
  });

  test('when the asking run is gone, only a binding that reads nothing but the answers starts', async () => {
    const reads = await prepareWith({ 'build.json': trigger({ issue: { input: 'issue' } }) });
    expect(reads.build?.(SETTLED, null, NO_ITEM_ROWS)).toMatchObject([
      { outcome: 'unmatched', reason: expect.stringContaining(`run '${RUN_ID}'`) },
    ]);
    const answersOnly = await prepareWith({
      'build.json': trigger({ decisions: { answers: true } }),
    });
    expect(answersOnly.build?.(SETTLED, null, NO_ITEM_ROWS)).toMatchObject([
      {
        outcome: 'matched',
        bindings: [
          {
            eventInputs: {
              decisions: [
                { question: 'Question 0?', closedAs: 'answered', option: { id: 'keep' } },
                { question: 'Question 1?', closedAs: 'withdrawn', answer: null, option: null },
              ],
            },
          },
        ],
      },
    ]);
  });

  describe("a binding that reads the asking run's inputs", () => {
    const beside = {
      'check.json': trigger({ decisions: { answers: true } }, PROJECT_CWD, {}, 'check'),
    };

    test('is refused alone when the asking workflow does not declare the name', async () => {
      const { directory, build } = await prepareWith({
        'build.json': trigger({ issue: { input: 'isue' } }),
        ...beside,
      });
      const [refused, started, ...rest] = build?.(SETTLED, { metadata: {} }, NO_ITEM_ROWS) ?? [];
      expect(rest).toEqual([]);
      expect(refused).toMatchObject({
        outcome: 'unmatched',
        evaluatedBindings: [
          {
            reason: "input 'issue' reads 'isue', which 'plan' does not declare",
            refused: {
              reason: 'inputs_unmapped',
              binding: { file: join(directory, 'build.json') },
            },
          },
        ],
      });
      expect(started?.outcome).toBe('matched');
    });

    test('starts without a declared input the run was not given', async () => {
      const { build } = await prepareWith({
        'build.json': trigger({ issue: { input: 'issue' }, note: { input: 'note' } }),
      });
      const [receipt] = build?.(SETTLED, { metadata: {} }, NO_ITEM_ROWS) ?? [];
      expect(receipt?.outcome).toBe('matched');
      expect(receipt?.bindings?.[0]?.eventInputs).toEqual({ issue: 'Fix the login page' });
    });

    test('is refused alone, for a retry, when the definitions cannot be read; the set still settles', async () => {
      const { build } = await prepareWith(
        { 'build.json': trigger({ issue: { input: 'issue' } }), ...beside },
        () => Promise.reject(new Error('config is broken'))
      );
      expect(build?.(SETTLED, { metadata: {} }, NO_ITEM_ROWS)).toMatchObject([
        {
          outcome: 'unmatched',
          reason: expect.stringContaining('config is broken'),
          evaluatedBindings: [{ refused: { reason: 'launch_preparation_failed' } }],
        },
        { outcome: 'matched' },
      ]);
    });

    test('is the only one that costs a read of the definitions', async () => {
      const read: string[] = [];
      const runInputsOf = async (runId: string) => {
        read.push(runId);
        return ASKING_INPUTS;
      };
      await prepareWith(beside, runInputsOf);
      expect(read).toEqual([]);
      await prepareWith(
        { 'build.json': trigger({ issue: { input: 'issue' } }), ...beside },
        runInputsOf
      );
      expect(read).toEqual([RUN_ID]);
    });
  });

  test.each([
    [
      'of pack a',
      { metadata: { dispatch: { base_branch: '', pack: 'a', pack_workflow: 'plan' } } },
      ['a', 'by-hand'],
    ],
    ['that recorded no pack', { metadata: {} }, ['by-hand']],
    // Its pack is not known, so the name decides and the answer is not lost.
    ['that was deleted', null, ['a', 'b', 'by-hand']],
  ])('the asks of a run %s start the rules that follow it', async (_, run, started) => {
    const { build } = await prepareWith(packRules());
    const receipts = build?.(SETTLED, run, NO_ITEM_ROWS) ?? [];
    expect(receipts.map(({ receipt }) => receipt.sourceInstanceId).sort()).toEqual(started);
    expect(receipts.every(({ outcome }) => outcome === 'matched')).toBe(true);
  });

  test('a binding that launches in another project starts nothing', async () => {
    const elsewhere = await prepareWith({
      'build.json': trigger({ decisions: { answers: true } }, '/srv/other'),
    });
    expect(elsewhere.build?.(SETTLED, null, NO_ITEM_ROWS)).toEqual([]);
  });

  describe('with option', () => {
    const answered = (
      position: number,
      answer: { decision: string; text: string } | { text: string }
    ) => storedAsk(position, { as: 'answered', answer, act });
    const started = (
      receipts:
        | readonly { bindings?: readonly { launch: { workflowName: string } }[] }[]
        | undefined
    ) =>
      (receipts ?? []).flatMap(receipt => receipt.bindings ?? []).map(b => b.launch.workflowName);
    const routes = {
      'keep.json': trigger({}, PROJECT_CWD, { option: 'keep' }, 'build'),
      'drop.json': trigger({}, PROJECT_CWD, { option: 'drop' }, 'replan'),
    };

    test('each option starts its own binding, once', async () => {
      const { build } = await prepareWith(routes);
      expect(
        started(build?.([answered(0, { decision: 'keep', text: '' })], null, NO_ITEM_ROWS))
      ).toEqual(['build']);
      expect(
        started(build?.([answered(0, { decision: 'drop', text: '' })], null, NO_ITEM_ROWS))
      ).toEqual(['replan']);
    });

    test.each([
      ['an option no binding names', [answered(0, { decision: 'other', text: 'hold it' })]],
      ['a text-only answer', [answered(0, { text: 'keep it' })]],
      ['a set whose every ask was withdrawn', [SETTLED[1]]],
      [
        'a mixed set',
        [answered(0, { decision: 'keep', text: '' }), answered(1, { decision: 'drop', text: '' })],
      ],
    ] as const)('%s starts no option binding', async (_, rows) => {
      const { build } = await prepareWith(routes);
      expect(build?.(rows, null, NO_ITEM_ROWS)).toEqual([]);
    });

    test('withdrawn asks are not counted, and a binding without option still starts on a mixed set', async () => {
      const { build } = await prepareWith({
        ...routes,
        'review.json': trigger({}, PROJECT_CWD, {}, 'review'),
      });
      expect(
        started(
          build?.([answered(0, { decision: 'keep', text: '' }), SETTLED[1]], null, NO_ITEM_ROWS)
        )
      ).toEqual(['build', 'review']);
      expect(
        started(
          build?.(
            [
              answered(0, { decision: 'keep', text: '' }),
              answered(1, { decision: 'drop', text: '' }),
            ],
            null,
            NO_ITEM_ROWS
          )
        )
      ).toEqual(['review']);
    });

    test('is refused beside settled: withdrawn', () => {
      const parsed = triggerConfigSchema.safeParse(
        trigger({}, PROJECT_CWD, { option: 'keep', settled: 'withdrawn' })
      );
      expect(parsed.error?.issues.map(issue => issue.path.at(-1))).toEqual(['option']);
    });

    test('trigger check reports two files that both start when one option is chosen', async () => {
      const { bindings } = await readAsksSettledBindings(
        await triggersWith({
          'a-keep.json': trigger({}, PROJECT_CWD, { option: 'keep' }, 'build'),
          'b-keep.json': trigger({}, PROJECT_CWD, { option: 'keep' }, 'review'),
          'c-drop.json': trigger({}, PROJECT_CWD, { option: 'drop' }, 'replan'),
          'd-answered.json': trigger({}, PROJECT_CWD, {}, 'deliver'),
          'e-withdrawn.json': trigger({}, PROJECT_CWD, { settled: 'withdrawn' }, 'close'),
          'f-elsewhere.json': trigger({}, PROJECT_CWD, { option: 'drop' }, 'replan-elsewhere'),
          'g-other-asker.json': trigger(
            {},
            PROJECT_CWD,
            { option: 'keep', workflowName: 'review' },
            'build-after-review'
          ),
        })
      );
      const projects = bindings.map(b =>
        b.file.endsWith('f-elsewhere.json') ? 'other' : 'widgets'
      );
      const reported = optionOverlaps(bindings, projects).map(problems =>
        problems.map(problem => /(\w)-\w+\.json/.exec(problem)?.[1])
      );
      expect(reported).toEqual([['b', 'd'], ['a', 'd'], ['d'], ['a', 'b', 'c'], [], [], []]);
    });
  });

  test("two packs' rules on one option do not overlap, and a rule by hand overlaps both", async () => {
    const { bindings } = await readAsksSettledBindings(
      await triggersWith(packRules({ option: 'keep' }))
    );
    const reported = optionOverlaps(
      bindings,
      bindings.map(() => 'widgets')
    );
    expect(reported.map(problems => problems.length)).toEqual([1, 1, 2]);
  });

  describe('with checkout: asking-run', () => {
    const takesCheckout = { 'build.json': trigger({}, PROJECT_CWD, { checkout: 'asking-run' }) };
    const commit = 'a'.repeat(40);

    test('hands on the checkout the asking run recorded when it ended', async () => {
      const { build } = await prepareWith(takesCheckout);
      const metadata = asksCheckoutMetadata({
        handoff: { runId: RUN_ID, branch: 'archon/plan-1', commit },
        worktree: tmpdir(),
      });
      expect(build?.(SETTLED, { metadata }, NO_ITEM_ROWS)).toMatchObject([
        {
          outcome: 'matched',
          bindings: [
            {
              checkoutFrom: { runId: RUN_ID, branch: 'archon/plan-1', commit },
              launch: { isolation: { kind: 'worktree', branch: 'archon/plan-1' } },
            },
          ],
        },
      ]);
    });

    test.each([
      [
        'a recorded refusal',
        { metadata: asksCheckoutMetadata({ refused: 'the worktree is gone' }) },
        'the worktree is gone',
      ],
      ['no record', { metadata: {} }, 'recorded no checkout'],
      ['a deleted asking run', null, 'no longer exists'],
    ] as const)('refuses the start naming why on %s', async (_, run, why) => {
      const { build } = await prepareWith(takesCheckout);
      const [receipt] = build?.(SETTLED, run, NO_ITEM_ROWS) ?? [];
      expect(receipt).toMatchObject({ outcome: 'unmatched', bindings: [] });
      expect(receipt?.reason).toContain(`Checkout: `);
      expect(receipt?.reason).toContain(why);
    });

    test("the checkout is read at an asking run's completion only when such a binding matches, and at every waiting run's", async () => {
      const run: WorkflowRun = {
        origin: { conversationId: 'conv-plan' },
        id: RUN_ID,
        workflow_name: 'plan',
        conversation_id: 'conv-plan',
        parent_conversation_id: null,
        codebase_id: null,
        status: 'completed',
        outcome: null,
        completed_outcome: null,
        user_message: 'plan it',
        metadata: {},
        active_phase_started_at: null,
        started_at: new Date('2026-11-16T09:00:00.000Z'),
        completed_at: new Date('2026-11-16T09:30:00.000Z'),
        last_activity_at: null,
        working_path: null,
        user_id: null,
        parent_run_id: null,
        adopted_from_run_id: null,
        output_root: null,
        checkout_baseline: null,
        files_retired_at: null,
        item_id: ITEM.id,
      };
      const readsFor = async (files: Record<string, unknown>, waits = false) => {
        const directory = await triggersWith(files);
        const reads: string[] = [];
        const checkout = await createAsksCheckout({
          triggersDirectory: () => directory,
          getItem: async id => (id === ITEM.id ? ITEM : null),
          projectKeyOf: async cwd => (cwd === PROJECT_CWD ? ITEM.projectKey : 'acme/other'),
          getRun: async () => null,
          endedCheckout: async ended => {
            reads.push(ended.id);
            return { refused: 'read' };
          },
        })(run, { waits });
        return { checkout, reads };
      };
      expect(await readsFor(takesCheckout)).toEqual({
        checkout: { refused: 'read' },
        reads: [RUN_ID],
      });
      expect(await readsFor({ 'build.json': trigger({}) })).toEqual({
        checkout: undefined,
        reads: [],
      });
      expect(
        await readsFor({ 'build.json': trigger({}, '/srv/other', { checkout: 'asking-run' }) })
      ).toEqual({ checkout: undefined, reads: [] });
      // A wake binding is plugin config, which completion cannot see.
      expect(await readsFor({}, true)).toEqual({ checkout: { refused: 'read' }, reads: [RUN_ID] });
    });
  });
});
