import { describe, expect, test } from 'bun:test';
import { mkdir, mkdtemp, symlink, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { trackTempRoots } from '@archon/paths/test-utils';
import type { RunEndedFacts } from '@archon/workflows/deps';
import type { WorkflowRun } from '@archon/workflows/schemas/workflow-run';
import { triggerConfigSchema, type EndedCheckout } from '@archon/workflows/schemas/resource-start';
import type {
  ResourceStartBindingIntent,
  SourceReceiptInput,
  TriggerConfig,
} from '@archon/workflows/schemas/resource-start';
import type { StoredItemAsk } from '@archon/workflows/schemas/item-ask';
import {
  createRunEndedStarts,
  launchProjectKey,
  readOnBindings,
  readStartFiles,
  rebuiltStart,
  startRevision,
  triggerRevision,
  type OnBinding,
} from './run-ended';
import { itemAnswers, type ItemAnswers } from './item-answers';
import { runEndedStops } from './run-ended-stops';
import { readUnknownTriggerKeys, readTriggerFileHosts } from './trigger-files';

const track = trackTempRoots();

const ITEM = { id: 'item-row', projectKey: 'acme/widgets', key: 'issue-7' };
const PROJECT_CWD = '/srv/widgets';

function endedRun(fields: Partial<WorkflowRun> = {}): WorkflowRun {
  return {
    origin: null,
    id: '9b2f6f0e-31a4-4d0c-8f0a-3f6c2f1b7a01',
    workflow_name: 'plan',
    conversation_id: null,
    parent_conversation_id: null,
    codebase_id: null,
    status: 'running',
    outcome: null,
    completed_outcome: null,
    user_message: '',
    metadata: {},
    active_phase_started_at: null,
    started_at: new Date('2026-11-16T09:00:00.000Z'),
    completed_at: null,
    last_activity_at: null,
    working_path: null,
    user_id: null,
    parent_run_id: null,
    adopted_from_run_id: null,
    output_root: null,
    checkout_baseline: null,
    files_retired_at: null,
    item_id: ITEM.id,
    ...fields,
  };
}

function facts(fields: Partial<RunEndedFacts> = {}): RunEndedFacts {
  return {
    run: endedRun(),
    declaredInputs: ['issue'],
    outcomeForm: { kind: 'enum', values: ['planned', 'blocked'] },
    outcome: { kind: 'enum', value: 'planned' },
    result: { outcome: 'planned', plan: { steps: ['a', 'b'] } },
    inputs: { issue: 'Fix the login page' },
    ...fields,
  };
}

function trigger(
  fields: { cwd?: string; on?: unknown; sourceInstanceId?: string; pack?: string } = {}
) {
  return {
    version: 1,
    sourceInstanceId: fields.sourceInstanceId ?? 'build-after-plan',
    ...(fields.pack === undefined
      ? {}
      : { pack: { key: fields.pack, repository: 'github.com/acme/widgets', binding: 'build' } }),
    binding: {
      bindingId: 'build',
      bindingRevision: null,
      hostId: 'factory-host',
      runAsUserId: 'operator',
      resource: 'build',
      overlap: 'queue',
      launch: {
        cwd: fields.cwd ?? PROJECT_CWD,
        workflowName: 'build',
        inputs: {},
        isolation: { kind: 'default' },
      },
    } satisfies TriggerConfig['binding'],
    on: fields.on ?? {
      runEnded: {
        workflowName: 'plan',
        outcome: 'planned',
        inputs: { plan: { result: '/plan' }, issue: { input: 'issue' } },
      },
    },
  };
}

describe('rebuilt waiting starts', () => {
  const config = trigger();
  const intent: ResourceStartBindingIntent = { ...config.binding, bindingRevision: '1' };
  const runEnded: OnBinding = {
    file: 'build.json',
    sourceInstanceId: config.sourceInstanceId,
    binding: config.binding,
    kind: 'runEnded',
    trigger: { workflowName: 'plan', outcome: 'planned', checkout: 'ended-run' },
  };
  const asksSettled: OnBinding = {
    file: 'build-after-answers.json',
    sourceInstanceId: config.sourceInstanceId,
    binding: config.binding,
    kind: 'asksSettled',
    trigger: { workflowName: 'plan', settled: 'answered', checkout: 'asking-run' },
  };
  const endedReceipt = {
    sourceActor: {
      source: 'archon-run-ended',
      id: 'ended-run',
      display: 'planned',
    } satisfies NonNullable<SourceReceiptInput['sourceActor']>,
    itemKey: ITEM.key,
  };
  const settledReceipt = {
    sourceActor: {
      source: 'archon-asks-settled',
      id: 'asking-run',
      display: 'answered',
    } satisfies NonNullable<SourceReceiptInput['sourceActor']>,
    itemKey: ITEM.key,
  };
  const handoff = {
    runId: 'ended-run',
    branch: 'archon/build-1',
    commit: 'a'.repeat(40),
  };
  const stored: ResourceStartBindingIntent = { ...intent, checkoutFrom: handoff };

  test.each([
    ['run-ended', runEnded, endedReceipt],
    ['asks-settled', asksSettled, settledReceipt],
  ] as const)(
    'a %s file that newly takes a checkout is refused when the start recorded no hand-off',
    (_case, file, cause) => {
      expect(rebuiltStart(file, cause, { inputs: {} }, intent, new Date())).toMatchObject({
        refused: { reason: 'checkout_refused' },
      });
    }
  );

  test.each([
    ['ended', runEnded, endedReceipt],
    ['asking', asksSettled, settledReceipt],
  ] as const)('a recorded hand-off still rebuilds on the %s run branch', (_case, file, cause) => {
    expect(
      rebuiltStart(file, cause, { inputs: {} }, stored, new Date('2026-12-03T00:00:00.000Z'))
    ).toMatchObject({
      intent: {
        checkoutFrom: handoff,
        launch: { isolation: { kind: 'worktree', branch: 'archon/build-1' } },
      },
    });
  });
});

// A binding without `checkout` never reads the ended run's checkout.
const noCheckout = (): Promise<EndedCheckout> =>
  Promise.reject(new Error('no binding here reads the checkout'));
// A binding without `{item: 'answers'}` never reads the item's answers.
const noItemAnswers = (): Promise<never> =>
  Promise.reject(new Error("no binding here reads the item's answers"));

async function triggersWith(
  files: Record<string, unknown>,
  endedCheckout: (run: WorkflowRun) => Promise<EndedCheckout> = noCheckout,
  readItemAnswers: (itemId: string) => Promise<ItemAnswers> = noItemAnswers
) {
  const directory = track(await mkdtemp(join(tmpdir(), 'archon-run-ended-')));
  for (const [name, value] of Object.entries(files))
    await writeFile(
      join(directory, name),
      typeof value === 'string' ? value : JSON.stringify(value)
    );
  return createRunEndedStarts({
    triggersDirectory: () => directory,
    getItem: async id => (id === ITEM.id ? ITEM : null),
    projectKeyOf: async cwd => (cwd === PROJECT_CWD ? ITEM.projectKey : 'acme/other'),
    endedCheckout,
    readItemAnswers,
    now: () => new Date('2026-11-16T10:00:00.000Z'),
  });
}

describe('run-ended starts', () => {
  test('a matching binding becomes one receipt on the item, caused by the ended run', async () => {
    const starts = await triggersWith({
      'build.json': trigger(),
      // A schedule or fire-only file is not a run-ended binding and is not read further.
      'refresh.json': { ...trigger({ sourceInstanceId: 'refresh' }), on: undefined },
    });
    const [receipt, ...rest] = (await starts(facts())).receipts;
    expect(rest).toEqual([]);
    expect(receipt).toMatchObject({
      outcome: 'matched',
      receipt: {
        sourceInstanceId: 'build-after-plan',
        deliveryId: endedRun().id,
        itemKey: ITEM.key,
        sourceActor: { source: 'archon-run-ended', id: endedRun().id, display: 'planned' },
      },
      bindings: [
        {
          bindingId: 'build',
          hostId: 'factory-host',
          eventInputs: { plan: { steps: ['a', 'b'] }, issue: 'Fix the login page' },
        },
      ],
    });
    expect(receipt?.bindings[0]?.bindingRevision).toMatch(/^[0-9a-f]{64}$/);
  });

  test.each([
    [
      'of pack a',
      { dispatch: { base_branch: '', pack: 'a', pack_workflow: 'plan' } },
      ['a', 'by-hand'],
    ],
    ['that recorded no pack', {}, ['by-hand']],
  ])("a run %s starts no other pack's rule", async (_, metadata, started) => {
    const starts = await triggersWith({
      'a.json': trigger({ sourceInstanceId: 'a', pack: 'a' }),
      'b.json': trigger({ sourceInstanceId: 'b', pack: 'b' }),
      'by-hand.json': trigger({ sourceInstanceId: 'by-hand' }),
    });
    const { receipts } = await starts(facts({ run: endedRun({ metadata }) }));
    expect(receipts.map(({ receipt }) => receipt.sourceInstanceId).sort()).toEqual(started);
  });

  test('the stage started is the one the binding names, whatever the ended run returned', async () => {
    const starts = await triggersWith({ 'build.json': trigger() });
    const [receipt] = (
      await starts(
        facts({ result: { outcome: 'planned', plan: 'p', next: 'deploy', workflow: 'deploy' } })
      )
    ).receipts;
    expect(receipt?.bindings.map(binding => binding.launch.workflowName)).toEqual(['build']);
  });

  test.each([
    ['another workflow', facts({ run: endedRun({ workflow_name: 'review' }) })],
    ['another outcome', facts({ outcome: { kind: 'enum', value: 'blocked' } })],
  ])('%s starts nothing', async (_label, ended) => {
    const starts = await triggersWith({ 'build.json': trigger() });
    expect(await starts(ended)).toEqual({ receipts: [], linked: [], unread: [] });
  });

  test('a run with no item reads no trigger file, so a malformed one cannot fail it', async () => {
    const directory = track(await mkdtemp(join(tmpdir(), 'archon-run-ended-')));
    await writeFile(join(directory, 'broken.json'), '{ not json');
    const dependencies = {
      triggersDirectory: () => directory,
      getItem: async () => ITEM,
      projectKeyOf: async () => ITEM.projectKey,
      endedCheckout: noCheckout,
      readItemAnswers: noItemAnswers,
    };
    const noItem = endedRun({ item_id: null });
    expect(await createRunEndedStarts(dependencies)(facts({ run: noItem }))).toEqual({
      receipts: [],
      linked: [],
      unread: [],
    });
  });

  test('a binding that launches in another project starts nothing, even with a bad mapping', async () => {
    const starts = await triggersWith({
      'build.json': trigger({
        cwd: '/srv/other',
        on: { runEnded: { workflowName: 'plan', outcome: 'typo' } },
      }),
    });
    expect(await starts(facts())).toEqual({ receipts: [], linked: [], unread: [] });
  });

  test('no triggers directory starts nothing', async () => {
    const starts = createRunEndedStarts({
      triggersDirectory: () => join(tmpdir(), `archon-no-triggers-${crypto.randomUUID()}`),
      getItem: async () => ITEM,
      projectKeyOf: async () => ITEM.projectKey,
      endedCheckout: noCheckout,
      readItemAnswers: noItemAnswers,
    });
    expect(await starts(facts())).toEqual({ receipts: [], linked: [], unread: [] });
  });

  test('a linked binding becomes a linked start for the write to resolve, and no receipt', async () => {
    const starts = await triggersWith({
      'each.json': trigger({
        sourceInstanceId: 'review-each',
        on: {
          runEnded: {
            workflowName: 'plan',
            outcome: 'planned',
            linked: { kind: 'part_of', holder: 'to' },
            inputs: { member: { item: 'key' }, plan: { result: '/plan' } },
          },
        },
      }),
    });
    const { receipts, linked } = await starts(facts());
    expect(receipts).toEqual([]);
    expect(linked).toMatchObject([
      {
        link: { kind: 'part_of', holder: 'to' },
        endedRunId: endedRun().id,
        endedItemId: ITEM.id,
        // Which member ended, and what it ended with.
        acceptance: {
          outcome: 'matched',
          receipt: {
            sourceInstanceId: 'review-each',
            sourceActor: { source: 'archon-run-ended', id: endedRun().id },
          },
          bindings: [{ eventInputs: { member: ITEM.key, plan: { steps: ['a', 'b'] } } }],
        },
      },
    ]);
    // Another outcome causes nothing.
    expect(await starts(facts({ outcome: { kind: 'enum', value: 'blocked' } }))).toEqual({
      receipts: [],
      linked: [],
      unread: [],
    });
  });

  describe('a linked binding that names its items', () => {
    const split = (inputs: Record<string, unknown> = { brief: { entry: '/brief' } }) =>
      triggersWith({
        'split.json': trigger({
          sourceInstanceId: 'order-after-split',
          on: {
            runEnded: {
              workflowName: 'plan',
              outcome: 'planned',
              linked: { kind: 'part_of', holder: 'from', items: '/start' },
              inputs,
            },
          },
        }),
      });
    const withStart = (start: unknown) =>
      facts({ result: { outcome: 'planned', start } as RunEndedFacts['result'] });

    test('names each item to start, with the inputs its own entry maps', async () => {
      const starts = await split({ brief: { entry: '/brief' }, part_of: { item: 'key' } });
      const { receipts, linked } = await starts(
        withStart([
          { key: 'm1', brief: 'first' },
          { key: 'm2', brief: 'second' },
        ])
      );
      expect(receipts).toEqual([]);
      const [start] = linked;
      if (!start || !('named' in start)) throw new Error('no named linked start');
      expect(
        start.named.map(named => [
          named.key,
          named.acceptance.receipt.itemKey,
          named.acceptance.outcome === 'matched' ? named.acceptance.bindings[0]?.eventInputs : null,
        ])
      ).toEqual([
        ['m1', 'm1', { brief: 'first', part_of: ITEM.key }],
        ['m2', 'm2', { brief: 'second', part_of: ITEM.key }],
      ]);
      const [first, second] = start.named;
      expect(first?.acceptance.receipt.contentDigest).not.toBe(
        second?.acceptance.receipt.contentDigest
      );
      // What the write records on the ended run's item when 'm1' holds no such link.
      expect(first?.unlinked).toMatchObject({
        outcome: 'unmatched',
        receipt: { itemKey: ITEM.key, deliveryId: `${endedRun().id}:unlinked:m1` },
        // The item it was for, which a retry rebuilds it toward.
        evaluatedBindings: [{ status: 'rejected', itemKey: 'm1' }],
      });
      expect(first?.unlinked.reason).toContain(
        `item 'm1' is named at linked.items '/start' but holds no active part_of link (holder: from) to '${ITEM.key}'`
      );
    });

    test('an entry may be the key itself, read whole by an empty pointer', async () => {
      const starts = await split({ member: { entry: '' } });
      const [start] = (await starts(withStart(['m1']))).linked;
      if (!start || !('named' in start)) throw new Error('no named linked start');
      expect(start.named[0]?.acceptance).toMatchObject({
        receipt: { itemKey: 'm1' },
        bindings: [{ eventInputs: { member: 'm1' } }],
      });
    });

    test('an entry its input pointer misses refuses only its own start', async () => {
      const starts = await split();
      const [start] = (await starts(withStart([{ key: 'm1', brief: 'b' }, { key: 'm2' }]))).linked;
      if (!start || !('named' in start)) throw new Error('no named linked start');
      expect(start.named.map(named => named.acceptance.outcome)).toEqual(['matched', 'unmatched']);
      expect(start.named[1]?.acceptance.reason).toContain("entry pointer '/brief' did not resolve");
    });

    test('an empty list starts nothing and records nothing', async () => {
      expect(await (await split())(withStart([]))).toEqual({
        receipts: [],
        linked: [],
        unread: [],
      });
    });

    test.each([
      ['a missing list', undefined, 'did not resolve'],
      ['a value that is not a list', { key: 'm1' }, 'is not a list'],
      ['an entry with no key', [{ brief: 'b' }], 'entry 0 names no item key'],
      ['an empty key', ['m1', ''], 'entry 1 names no item key'],
      ['a key named twice', ['m1', { key: 'm1' }], "names item 'm1' more than once"],
    ])('%s refuses the binding on the ended item and starts none', async (_label, start, why) => {
      const starts = await split();
      const ended = start === undefined ? facts() : withStart(start);
      const { receipts, linked } = await starts(ended);
      expect(linked).toEqual([]);
      expect(receipts).toHaveLength(1);
      expect(receipts[0]).toMatchObject({
        outcome: 'unmatched',
        receipt: { itemKey: ITEM.key, deliveryId: endedRun().id },
      });
      expect(receipts[0]?.reason).toContain(`split.json: linked.items '/start' ${why}`);
    });
  });

  test('a linked binding naming an unknown link kind or taking a checkout does not read and starts nothing', async () => {
    for (const runEnded of [
      { linked: { kind: 'blocks', holder: 'to' } },
      { linked: { kind: 'part_of', holder: 'to' }, checkout: 'ended-run' },
    ]) {
      const starts = await triggersWith({
        'linked.json': trigger({
          on: { runEnded: { workflowName: 'plan', outcome: 'planned', ...runEnded } },
        }),
      });
      const { receipts, linked, unread } = await starts(facts());
      expect([receipts, linked]).toEqual([[], []]);
      expect(unread).toMatchObject([
        {
          reason: expect.stringContaining('linked.json is invalid'),
          fix: 'archon trigger remove build',
        },
      ]);
    }
  });

  test('a result pointer that names nothing is recorded as a rejected binding', async () => {
    const starts = await triggersWith({
      'build.json': trigger({
        on: {
          runEnded: {
            workflowName: 'plan',
            outcome: 'planned',
            inputs: { plan: { result: '/missing' } },
          },
        },
      }),
    });
    const [receipt, ...rest] = (await starts(facts())).receipts;
    expect(rest).toEqual([]);
    expect(receipt).toMatchObject({
      outcome: 'unmatched',
      bindings: [],
      evaluatedBindings: [{ bindingId: 'build', status: 'rejected' }],
    });
    // The receipt itself carries why, so `trigger list` shows it: the file and the pointer.
    expect(receipt?.reason).toContain('build.json');
    expect(receipt?.reason).toContain('/missing');
    expect(receipt?.evaluatedBindings?.[0]?.reason).toContain('/missing');
  });

  test('a matching binding that reads an input the ended workflow does not declare refuses only its own start, naming its file', async () => {
    const starts = await triggersWith({
      'build.json': trigger({
        on: {
          runEnded: {
            workflowName: 'plan',
            outcome: 'planned',
            inputs: { x: { input: 'secret' } },
          },
        },
      }),
      'check.json': trigger({
        sourceInstanceId: 'check-after-plan',
        on: { runEnded: { workflowName: 'plan', outcome: 'planned' } },
      }),
    });
    const { receipts, unread } = await starts(facts());
    expect(unread).toEqual([]);
    expect(receipts.map(receipt => [receipt.receipt.sourceInstanceId, receipt.outcome])).toEqual([
      ['build-after-plan', 'unmatched'],
      ['check-after-plan', 'matched'],
    ]);
    expect(receipts[0]).toMatchObject({
      evaluatedBindings: [
        { status: 'rejected', refused: { workflow: 'build', reason: 'inputs_unmapped' } },
      ],
    });
    expect(receipts[0]?.reason).toContain('build.json');
    expect(receipts[0]?.reason).toContain('secret');
  });

  test.each([undefined, '/start'])(
    "a linked binding that reads an undeclared input is refused once, on the ended run's item (items: %p)",
    async items => {
      const starts = await triggersWith({
        'each.json': trigger({
          on: {
            runEnded: {
              workflowName: 'plan',
              outcome: 'planned',
              linked: { kind: 'part_of', holder: 'to', ...(items ? { items } : {}) },
              inputs: { x: { input: 'secret' } },
            },
          },
        }),
      });
      const result = { outcome: 'planned', start: ['m1', 'm2'] };
      const { receipts, linked } = await starts(facts({ result }));
      expect(linked).toEqual([]);
      expect(receipts).toMatchObject([
        {
          receipt: { itemKey: ITEM.key, deliveryId: endedRun().id },
          evaluatedBindings: [
            {
              reason: "input 'x' reads 'secret', which 'plan' does not declare",
              refused: { reason: 'inputs_unmapped' },
            },
          ],
        },
      ]);
    }
  );

  // `trigger check` reports it: no end of the workflow could start it.
  test('a binding naming an outcome the ended workflow cannot complete with matches no end', async () => {
    const starts = await triggersWith({
      'build.json': trigger({ on: { runEnded: { workflowName: 'plan', outcome: 'plannned' } } }),
    });
    expect(await starts(facts())).toEqual({ receipts: [], linked: [], unread: [] });
  });

  test.each([
    ['a file that is not JSON', { 'broken.json': '{ not json' }, ['broken.json']],
    [
      'an invalid on.runEnded',
      { 'broken.json': trigger({ on: { runEnded: { workflowName: 'plan' } } }) },
      ['broken.json'],
    ],
    [
      'two files with one source',
      { 'a.json': trigger(), 'b.json': trigger() },
      ['a.json', 'b.json'],
    ],
  ])(
    '%s fails nothing: the end still starts the other bindings and names each file in unread',
    async (_label, files, named) => {
      const starts = await triggersWith({
        ...files,
        'check.json': trigger({
          sourceInstanceId: 'check-after-plan',
          on: { runEnded: { workflowName: 'plan', outcome: 'planned' } },
        }),
      });
      const { receipts, unread } = await starts(facts());
      expect(receipts.map(receipt => [receipt.receipt.sourceInstanceId, receipt.outcome])).toEqual([
        ['check-after-plan', 'matched'],
      ]);
      expect(unread).toHaveLength(named.length);
      for (const [index, name] of named.entries()) {
        expect(unread[index]?.file).toEndWith(name);
        expect(unread[index]?.reason).toContain(name);
        expect(unread[index]?.fix).not.toBe('');
      }
    }
  );

  test('an end with no outcome starts nothing, but still names a file that does not read', async () => {
    const starts = await triggersWith({ 'build.json': trigger(), 'broken.json': '{ not json' });
    const { receipts, linked, unread } = await starts({ run: endedRun() });
    expect([receipts, linked]).toEqual([[], []]);
    expect(unread).toMatchObject([{ file: expect.stringContaining('broken.json') }]);
  });

  test('a file that does not read is recorded by the end it may bind: its workflow ending or leaving asks, not a failure', async () => {
    const starts = await triggersWith({
      'asks.json': trigger({
        sourceInstanceId: 'asks',
        on: { asksSettled: { workflowName: 'plan', settled: 'sometimes' } },
      }),
      'failed.json': trigger({
        sourceInstanceId: 'failed',
        on: { runFailed: { workflowName: 'plan', unknown: 1 } },
      }),
      'review.json': trigger({ on: { runEnded: { workflowName: 'review' } } }),
    });
    expect((await starts(facts())).unread).toMatchObject([
      { file: expect.stringContaining('asks.json') },
    ]);
    expect(
      (await starts(facts({ run: endedRun({ workflow_name: 'review' }) }))).unread
    ).toMatchObject([{ file: expect.stringContaining('review.json') }]);
  });

  test('a binding whose project cannot be resolved fails naming its file', async () => {
    const directory = track(await mkdtemp(join(tmpdir(), 'archon-run-ended-')));
    await writeFile(join(directory, 'build.json'), JSON.stringify(trigger()));
    const dependencies = {
      triggersDirectory: () => directory,
      getItem: async () => ITEM,
      projectKeyOf: () => Promise.reject(new Error('Failed to find repo root for /srv/widgets')),
      endedCheckout: noCheckout,
      readItemAnswers: noItemAnswers,
    };
    const refused = createRunEndedStarts(dependencies)(facts());
    await expect(refused).rejects.toThrow('build.json');
    await expect(refused).rejects.toThrow('Failed to find repo root');
  });

  test('a binding that takes the ended checkout starts on its branch and records the commit', async () => {
    const handoff = { runId: endedRun().id, branch: 'archon/task-plan-1', commit: 'c'.repeat(40) };
    const reads: string[] = [];
    const checkoutTrigger = (sourceInstanceId: string) =>
      trigger({
        sourceInstanceId,
        on: { runEnded: { workflowName: 'plan', outcome: 'planned', checkout: 'ended-run' } },
      });
    const starts = await triggersWith(
      { 'build.json': checkoutTrigger('build'), 'check.json': checkoutTrigger('check') },
      async run => {
        reads.push(run.id);
        return { handoff };
      }
    );
    const { receipts } = await starts(facts());
    // Read once per completion, however many bindings take it.
    expect(reads).toEqual([endedRun().id]);
    for (const receipt of receipts)
      expect(receipt).toMatchObject({
        outcome: 'matched',
        bindings: [
          {
            checkoutFrom: handoff,
            launch: { isolation: { kind: 'worktree', branch: 'archon/task-plan-1' } },
          },
        ],
      });
  });

  test('a binding whose ended run left no checkout is rejected on its receipt, naming why', async () => {
    const gone = 'the checkout of the ended run is gone';
    const secret = 'ghp_0123456789abcdefghijklmnopqrstuvwxyz';
    const refused = `${gone}: https://bot:${secret}@example.com/acme/widgets`;
    const starts = await triggersWith(
      {
        'build.json': trigger({
          on: { runEnded: { workflowName: 'plan', outcome: 'planned', checkout: 'ended-run' } },
        }),
      },
      async () => ({ refused })
    );
    const [receipt] = (await starts(facts())).receipts;
    expect(receipt).toMatchObject({
      outcome: 'unmatched',
      bindings: [],
      evaluatedBindings: [{ bindingId: 'build', status: 'rejected' }],
    });
    expect(receipt?.reason).toContain('build.json');
    expect(receipt?.reason).toContain(gone);
    const refusal = receipt?.evaluatedBindings?.[0]?.refused;
    expect(refusal?.reason).toBe('checkout_refused');
    expect(refusal?.problem).toContain(gone);
    expect(refusal?.problem).not.toContain(secret);
  });

  test('a fixed isolation beside checkout: ended-run does not read, so the file starts nothing', async () => {
    const base = trigger({
      on: { runEnded: { workflowName: 'plan', outcome: 'planned', checkout: 'ended-run' } },
    });
    const file = {
      ...base,
      binding: {
        ...base.binding,
        launch: { ...base.binding.launch, isolation: { kind: 'in-place' as const } },
      },
    };
    const starts = await triggersWith({ 'build.json': file });
    const { receipts, unread } = await starts(facts());
    expect(receipts).toEqual([]);
    expect(unread[0]?.reason).toContain('binding.launch.isolation');
  });

  test("a binding reading the item's answers gets every settled set on the item, oldest answer first", async () => {
    const act = (at: string) => ({
      at,
      via: 'cli' as const,
      by: null,
      byProof: null,
      fromRun: null,
    });
    const stored = (
      runId: string,
      workflowName: string,
      position: number,
      closed: StoredItemAsk['closed']
    ): StoredItemAsk => ({
      id: `${runId}-${String(position)}`,
      itemId: ITEM.id,
      runId,
      workflowName,
      position,
      ask: {
        question: `${workflowName} ${String(position)}?`,
        context: 'Two readings.',
        options: [{ id: 'keep', does: 'Keep it.', cost: 'More to maintain.' }],
        recommendation: { option: 'keep', why: 'Nothing needs it gone.' },
        artifacts: [],
      },
      openedAt: '2026-11-16T09:00:00.000Z',
      closed,
    });
    const keep = { decision: 'keep', text: '' };
    // The rows come in the order the asks were left; plan's first ask was answered last.
    const rows: StoredItemAsk[] = [
      stored('plan-run', 'plan', 0, {
        as: 'answered',
        answer: keep,
        act: act('2026-11-16T09:40:00.000Z'),
      }),
      stored('plan-run', 'plan', 1, { as: 'withdrawn', act: act('2026-11-16T09:11:00.000Z') }),
      stored('old-check', 'check', 0, {
        as: 'replaced',
        at: '2026-11-16T09:20:00.000Z',
        byRunId: 'check-run',
      }),
      stored('check-run', 'check', 0, {
        as: 'answered',
        answer: keep,
        act: act('2026-11-16T09:30:00.000Z'),
      }),
      stored('review-run', 'review', 0, null),
    ];
    const reads: string[] = [];
    const answersTrigger = (sourceInstanceId: string) =>
      trigger({
        sourceInstanceId,
        on: {
          runEnded: {
            workflowName: 'plan',
            outcome: 'planned',
            inputs: { decisions: { item: 'answers' }, issue: { item: 'key' } },
          },
        },
      });
    const starts = await triggersWith(
      { 'build.json': answersTrigger('build'), 'check.json': answersTrigger('check') },
      noCheckout,
      async itemId => {
        reads.push(itemId);
        return itemAnswers({ events: [], asks: rows, rulings: [] });
      }
    );
    const { receipts } = await starts(facts());
    // Read once per completion, however many bindings read them.
    expect(reads).toEqual([ITEM.id]);
    expect(receipts).toHaveLength(2);
    for (const receipt of receipts)
      expect(receipt.bindings[0]?.eventInputs).toEqual({
        issue: ITEM.key,
        decisions: [
          {
            question: 'plan 1?',
            closedAs: 'withdrawn',
            answer: null,
            option: null,
            by: null,
            via: 'cli',
            at: '2026-11-16T09:11:00.000Z',
            workflowName: 'plan',
          },
          {
            question: 'check 0?',
            closedAs: 'answered',
            answer: keep,
            option: { id: 'keep', does: 'Keep it.' },
            by: null,
            via: 'cli',
            at: '2026-11-16T09:30:00.000Z',
            workflowName: 'check',
          },
          {
            question: 'plan 0?',
            closedAs: 'answered',
            answer: keep,
            option: { id: 'keep', does: 'Keep it.' },
            by: null,
            via: 'cli',
            at: '2026-11-16T09:40:00.000Z',
            workflowName: 'plan',
          },
        ],
      });
  });

  test("an unreadable ask on the item rejects only the binding that reads the item's answers", async () => {
    const starts = await triggersWith(
      {
        'build.json': trigger({
          on: {
            runEnded: {
              workflowName: 'plan',
              outcome: 'planned',
              inputs: { decisions: { item: 'answers' } },
            },
          },
        }),
        'check.json': trigger({ sourceInstanceId: 'check' }),
      },
      noCheckout,
      async () =>
        itemAnswers({
          events: [],
          asks: [{ type: 'degraded', reason: 'run_unreadable', runId: 'old-run' }],
          rulings: [],
        })
    );
    const receipts = (await starts(facts())).receipts;
    const build = receipts.find(receipt => receipt.receipt.sourceInstanceId === 'build-after-plan');
    expect(build).toMatchObject({ outcome: 'unmatched', bindings: [] });
    expect(build?.reason).toContain("run 'old-run'");
    expect(receipts.find(receipt => receipt.receipt.sourceInstanceId === 'check')).toMatchObject({
      outcome: 'matched',
    });
  });

  // A stale file for another project must not fail item runs of its workflow here.
  test('a launch from a checkout that no longer exists is in no project', async () => {
    const present = track(await mkdtemp(join(tmpdir(), 'archon-run-ended-cwd-')));
    const projectKeyOf = launchProjectKey(async () => ITEM.projectKey);
    expect(await projectKeyOf(present)).toBe(ITEM.projectKey);
    expect(await projectKeyOf(join(present, 'deleted'))).toBeNull();
  });
});

describe('the hosts trigger files name', () => {
  const file = (sourceInstanceId: string, hostId: string, extra: Record<string, unknown> = {}) =>
    JSON.stringify({
      version: 1,
      sourceInstanceId,
      binding: {
        bindingId: sourceInstanceId,
        bindingRevision: null,
        hostId,
        runAsUserId: 'user',
        resource: 'build',
        overlap: 'queue',
        launch: {
          cwd: '/project',
          workflowName: 'build',
          inputs: {},
          isolation: { kind: 'in-place' },
        },
      },
      ...extra,
    });

  test('are every distinct host, of any form, and a broken file is reported by name beside them', async () => {
    const directory = track(await mkdtemp(join(tmpdir(), 'archon-trigger-hosts-')));
    await writeFile(join(directory, 'a-fire.json'), file('fire', 'mac'));
    await writeFile(
      join(directory, 'b-timer.json'),
      file('timer', 'linux', { schedule: { intervalSeconds: 60, runAtLoad: false } })
    );
    await writeFile(
      join(directory, 'c-on.json'),
      file('on', 'mac', {
        on: { runEnded: { workflowName: 'plan', outcome: 'planned', inputs: {} } },
      })
    );
    await writeFile(join(directory, 'd-broken.json'), '{ not json');
    await writeFile(join(directory, 'e-staged.json.tmp'), file('staged', 'staged-host'));
    const { hostIds, failures } = await readTriggerFileHosts(directory);
    expect(hostIds).toEqual(['mac', 'linux']);
    expect(failures.map(failure => failure.message)).toEqual([
      expect.stringContaining('d-broken.json'),
    ]);
  });

  test('are none when the directory does not exist', async () => {
    const directory = track(await mkdtemp(join(tmpdir(), 'archon-trigger-hosts-')));
    expect(await readTriggerFileHosts(join(directory, 'missing'))).toEqual({
      hostIds: [],
      failures: [],
    });
  });
});

describe('trigger files a newer writer or a removal changed', () => {
  const onFile = (extra: Record<string, unknown> = {}) =>
    JSON.stringify({
      version: 1,
      sourceInstanceId: 'build-after-plan',
      binding: {
        bindingId: 'build-after-plan',
        bindingRevision: null,
        hostId: 'host',
        runAsUserId: 'user',
        resource: 'build',
        overlap: 'queue',
        launch: {
          cwd: '/project',
          workflowName: 'build',
          inputs: {},
          isolation: { kind: 'default' },
        },
      },
      on: { runEnded: { workflowName: 'plan', outcome: 'planned' } },
      ...extra,
    });

  test('a file with a top-level key this binary does not know still reads, and the key is reported', async () => {
    const directory = track(await mkdtemp(join(tmpdir(), 'archon-trigger-unknown-')));
    await writeFile(
      join(directory, 'a.json'),
      onFile({ pack: { key: 'p', repository: 'r', binding: 'b', later: 1 }, schedul: {} })
    );
    await writeFile(join(directory, 'b.json'), onFile({ sourceInstanceId: 'other' }));
    expect((await readOnBindings(directory)).bindings.map(entry => entry.sourceInstanceId)).toEqual(
      ['build-after-plan', 'other']
    );
    expect(await readUnknownTriggerKeys(directory)).toEqual([
      { file: join(directory, 'a.json'), keys: ['schedul'] },
    ]);
  });

  // A dangling link is listed by the directory read and gone by the file read: the order a
  // removal between the two produces. Windows needs a privilege to create one.
  test.skipIf(process.platform === 'win32')(
    'a file listed but gone by its read counts as never listed',
    async () => {
      const directory = track(await mkdtemp(join(tmpdir(), 'archon-trigger-gone-')));
      await writeFile(join(directory, 'a.json'), onFile());
      await symlink(join(directory, 'missing'), join(directory, 'gone.json'));

      expect(
        (await readOnBindings(directory)).bindings.map(entry => entry.sourceInstanceId)
      ).toEqual(['build-after-plan']);
      const files = await readStartFiles(directory);
      expect(files.unread).toEqual([]);
      expect([...files.hosts]).toEqual(['host']);
    }
  );
});

describe('the triggers directory, each file read on its own', () => {
  test('returns the files that read and names each one that does not with its fix', async () => {
    const directory = track(await mkdtemp(join(tmpdir(), 'archon-on-bindings-')));
    const fromPack = { key: 'acme.factory', repository: 'github.com/acme/widgets', binding: 'b' };
    await writeFile(join(directory, 'a-good.json'), JSON.stringify(trigger()));
    await writeFile(join(directory, 'b-not-json.json'), '{ not json');
    await writeFile(
      join(directory, 'c-invalid.json'),
      JSON.stringify({
        ...trigger({ sourceInstanceId: 'c', on: { runEnded: {} } }),
        pack: fromPack,
      })
    );
    await writeFile(
      join(directory, 'd-twin.json'),
      JSON.stringify(trigger({ sourceInstanceId: 'd' }))
    );
    await writeFile(
      join(directory, 'e-twin.json'),
      JSON.stringify(trigger({ sourceInstanceId: 'd' }))
    );

    const read = await readOnBindings(directory);
    expect(read.bindings.map(binding => binding.file)).toEqual([join(directory, 'a-good.json')]);
    expect(read.unread).toEqual([
      {
        file: join(directory, 'b-not-json.json'),
        reason: expect.stringContaining('b-not-json.json is not readable JSON'),
        fix: `fix the JSON in ${join(directory, 'b-not-json.json')} or delete it`,
        loose: {},
      },
      {
        file: join(directory, 'c-invalid.json'),
        reason: expect.stringContaining('c-invalid.json is invalid'),
        fix: 'archon trigger remove build or archon pack bindings acme.factory --repo github.com/acme/widgets --apply',
        loose: {
          bindingId: 'build',
          sourceInstanceId: 'c',
          hostId: 'factory-host',
          on: { kind: 'runEnded' },
        },
      },
      expect.objectContaining({
        file: join(directory, 'd-twin.json'),
        reason: expect.stringContaining(join(directory, 'e-twin.json')),
      }),
      expect.objectContaining({
        file: join(directory, 'e-twin.json'),
        reason: expect.stringContaining(join(directory, 'd-twin.json')),
      }),
    ]);

    // The start host still files each start under its own files, the twins together.
    const files = await readStartFiles(directory);
    expect(files.unread.map(error => error.message)).toEqual([
      expect.stringContaining('b-not-json.json'),
      expect.stringContaining('c-invalid.json'),
    ]);
    // Only the file naming no source and host may be any start's file.
    expect(files.unnamed.map(error => error.message)).toEqual([
      expect.stringContaining('b-not-json.json'),
    ]);
    expect([...files.byStart.keys()].map(key => JSON.parse(key) as unknown)).toEqual([
      ['build-after-plan', 'factory-host'],
      ['c', 'factory-host'],
      ['d', 'factory-host'],
    ]);
  });
});

/**
 * A waiting start whose recorded revision differs from its file's is taken for an edited one,
 * so these hashes hold across releases. A change here rebuilds every start that waits.
 */
test('the revision of a file of each kind is the one earlier releases recorded', async () => {
  const directory = track(await mkdtemp(join(tmpdir(), 'archon-revisions-')));
  const kinds = {
    runEnded: {
      workflowName: 'plan',
      outcome: 'planned',
      inputs: { plan: { result: '/plan' }, issue: { input: 'issue' } },
      checkout: 'ended-run',
    },
    runFailed: {
      workflowName: 'plan',
      inputs: { issue: { input: 'issue' } },
      checkout: 'ended-run',
    },
    asksSettled: {
      workflowName: 'plan',
      settled: 'answered',
      option: 'go',
      inputs: { answers: { answers: true } },
      checkout: 'asking-run',
    },
  };
  const revisions: Record<string, string> = {};
  for (const [kind, form] of Object.entries(kinds)) {
    const file = trigger({ cwd: '/project', sourceInstanceId: kind, on: { [kind]: form } });
    await writeFile(join(directory, `${kind}.json`), JSON.stringify(file));
    revisions[kind] = triggerRevision(triggerConfigSchema.parse(file));
  }

  const read = await readOnBindings(directory);

  expect(read.unread).toEqual([]);
  expect(
    Object.fromEntries(read.bindings.map(file => [file.sourceInstanceId, startRevision(file)]))
  ).toEqual(revisions);
  expect(revisions).toEqual({
    runEnded: '6141091f89fdaf2fcfc1572c816ab9d884171e8095a84088a23640b3879563e5',
    runFailed: '23caf50cf5a3977eff555b50fd80b97d0d689c21d18bab2ac376a6dccb7756ae',
    asksSettled: 'b26798c7850431d641805a1f5e58953b5407477d46a48008518490e0c58eb411',
  });
});

describe('the triggers directory as the check reads it', () => {
  test('is missing, and stays missing, when it does not exist; starts still read no bindings', async () => {
    const missing = join(track(await mkdtemp(join(tmpdir(), 'archon-on-bindings-'))), 'missing');
    expect(await readOnBindings(missing)).toEqual({ exists: false, bindings: [], unread: [] });
    expect(existsSync(missing)).toBe(false);
  });

  test('exists with no bindings when empty', async () => {
    const directory = track(await mkdtemp(join(tmpdir(), 'archon-on-bindings-')));
    expect(await readOnBindings(directory)).toEqual({ exists: true, bindings: [], unread: [] });
  });

  test('fails with the original error when it cannot be read', async () => {
    const directory = track(await mkdtemp(join(tmpdir(), 'archon-on-bindings-')));
    // A file where the directory belongs. A path through the file would not do: Windows
    // reports it as ENOENT, which reads as a missing directory.
    const file = join(directory, 'triggers');
    await writeFile(file, '');
    await expect(readOnBindings(file)).rejects.toMatchObject({
      code: 'ENOTDIR',
      syscall: 'scandir',
      path: file,
    });
  });
});

describe('the outcomes after which an item stops', () => {
  test('are those of a named step workflow that neither end the item nor start a step on it', async () => {
    const root = track(await mkdtemp(join(tmpdir(), 'archon-run-ended-stops-')));
    const workflows = join(root, '.archon', 'workflows');
    await mkdir(workflows, { recursive: true });
    const stage = (name: string, returns: string, observes = false): string =>
      `name: ${name}\ndescription: ${name}\n${observes ? 'observes: true\n' : ''}returns: ${returns}\nnodes:\n  - id: result\n    bash: echo '{}'\n    output_format:\n      type: object\n      properties:\n        stage: { type: string, enum: [approve, replan, landed, advise] }\n      required: [stage]\n`;
    await writeFile(
      join(workflows, 'deliver.yaml'),
      stage('deliver', '{ node: result, outcome: stage, ends: [landed] }')
    );
    await writeFile(
      join(workflows, 'shadow.yaml'),
      stage('shadow', '{ node: result, outcome: stage }', true)
    );
    await writeFile(
      join(workflows, 'review.yaml'),
      stage('review', '{ node: result, outcome: stage, asks: asks }')
    );
    const binding = {
      bindingId: 'b',
      bindingRevision: null,
      hostId: 'host',
      runAsUserId: 'operator',
      resource: 'r',
      overlap: 'queue' as const,
      launch: {
        cwd: root,
        workflowName: 'review',
        inputs: {},
        isolation: { kind: 'default' as const },
      },
    };

    const stops = await runEndedStops(
      [
        {
          file: 'b.json',
          sourceInstanceId: 'b',
          binding,
          kind: 'runEnded',
          trigger: { workflowName: 'deliver', outcome: 'approve' },
        },
        {
          file: 'l.json',
          sourceInstanceId: 'l',
          binding: { ...binding, bindingId: 'l' },
          kind: 'runEnded',
          trigger: {
            workflowName: 'deliver',
            outcome: 'replan',
            linked: { kind: 'part_of' as const, holder: 'to' as const },
          },
        },
        {
          file: 'm.json',
          sourceInstanceId: 'm',
          binding: {
            ...binding,
            bindingId: 'm',
            launch: { ...binding.launch, workflowName: 'gone' },
          },
          kind: 'runEnded',
          trigger: { workflowName: 'review', outcome: 'approve' },
        },
        {
          file: 's.json',
          sourceInstanceId: 's',
          binding: {
            ...binding,
            bindingId: 's',
            launch: { ...binding.launch, workflowName: 'shadow' },
          },
          kind: 'runEnded',
          trigger: { workflowName: 'deliver', outcome: 'advise' },
        },
        {
          file: 'u.json',
          sourceInstanceId: 'u',
          binding: { ...binding, bindingId: 'u', runAsUserId: 'alice' },
          kind: 'runEnded',
          trigger: { workflowName: 'deliver', outcome: 'replan' },
        },
      ],
      [],
      {
        loadConfig: async () => ({
          assistant: 'claude' as const,
          assistants: { claude: {}, codex: {} },
          commands: {},
        }),
        isKnownUser: async id => id !== 'alice',
        projectOf: async () => null,
        githubDeps: () => ({ store: { getCodebase: async () => null } }),
        projectKeyOf: async () => 'acme/widgets',
      }
    );

    // `deliver:approve` is bound to a step and `landed` ends the item; `replan` is bound only
    // to a start on linked items and by a file with an unknown run-as user, whose starts are
    // refused, and `advise` only to `shadow`, which observes its item and starts no step.
    // `review:approve` is bound by a file that starts a missing workflow, so its runs start
    // nothing, and `review` stops its item only when a run leaves no ask.
    // `shadow` observes its item, so none of its outcomes stops it.
    // Which outcomes stop, not their order: discovery lists a directory in the file system's
    // order, which is sorted on APFS and hash order on ext4.
    const project = 'acme/widgets';
    const byKey = (a: { workflow: string; outcome: string }, b: typeof a): number =>
      `${a.workflow}:${a.outcome}`.localeCompare(`${b.workflow}:${b.outcome}`);
    expect([...stops].sort(byKey)).toEqual(
      [
        { project, workflow: 'deliver', outcome: 'replan', unless: [] },
        { project, workflow: 'deliver', outcome: 'advise', unless: [] },
        ...['approve', 'replan', 'landed', 'advise'].map(outcome => ({
          project,
          workflow: 'review',
          outcome,
          unless: ['asks' as const],
        })),
      ].sort(byKey)
    );
  });
});

test("another pack's rule does not hide an outcome that stops the item", async () => {
  const root = track(await mkdtemp(join(tmpdir(), 'archon-run-ended-packs-')));
  for (const key of ['a', 'b']) {
    const pack = join(root, key, '.archon', 'workflows', key);
    for (const folder of ['.pack', 'plan', 'build'])
      await mkdir(join(pack, folder), { recursive: true });
    await writeFile(join(pack, '.pack', 'pack.yaml'), '{}\n');
    await writeFile(
      join(pack, 'plan', 'plan.yaml'),
      "name: plan\ndescription: plan\nreturns: { node: result, outcome: stage }\nnodes:\n  - id: result\n    bash: echo '{}'\n    output_format:\n      type: object\n      properties:\n        stage: { type: string, enum: [planned] }\n      required: [stage]\n"
    );
    await writeFile(
      join(pack, 'build', 'build.yaml'),
      'name: build\ndescription: build\nnodes:\n  - id: one\n    bash: echo one\n'
    );
  }
  const fileOf = (key: string) => {
    const { binding, sourceInstanceId } = trigger({ cwd: root });
    return {
      file: `${key}.json`,
      sourceInstanceId,
      pack: { key, repository: 'github.com/acme/widgets', binding: 'build' },
      binding: { ...binding, launch: { ...binding.launch, discoveryCwd: join(root, key) } },
    };
  };
  const follows: OnBinding = {
    ...fileOf('a'),
    kind: 'runEnded',
    trigger: { workflowName: 'plan', outcome: 'planned' },
  };
  const other = fileOf('b');
  const startsPlan = {
    ...other,
    binding: { ...other.binding, launch: { ...other.binding.launch, workflowName: 'plan' } },
  };
  const deps = {
    loadConfig: async () => ({
      assistant: 'claude' as const,
      assistants: { claude: {}, codex: {} },
      commands: {},
    }),
    isKnownUser: async () => true,
    projectOf: async () => null,
    githubDeps: () => ({ store: { getCodebase: async () => null } }),
    projectKeyOf: async () => 'acme/widgets',
  };

  expect(await runEndedStops([follows], [], deps)).toEqual([]);
  expect(await runEndedStops([follows], [startsPlan], deps)).toMatchObject([
    { workflow: 'plan', outcome: 'planned' },
  ]);
});

test('each binding of a project reads the workflows of its own definition source', async () => {
  const root = track(await mkdtemp(join(tmpdir(), 'archon-run-ended-sources-')));
  const deps = {
    loadConfig: async () => ({
      assistant: 'claude' as const,
      assistants: { claude: {}, codex: {} },
      commands: {},
    }),
    isKnownUser: async () => true,
    projectOf: async () => null,
    githubDeps: () => ({ store: { getCodebase: async () => null } }),
    projectKeyOf: async () => 'acme/widgets',
  };
  const fireOnly = async (name: string) => {
    const source = join(root, `${name}-source`);
    await mkdir(join(source, '.archon', 'workflows'), { recursive: true });
    await writeFile(
      join(source, '.archon', 'workflows', `${name}.yaml`),
      `name: ${name}\ndescription: ${name}\nreturns: { node: result, outcome: stage }\nnodes:\n  - id: result\n    bash: echo '{}'\n    output_format:\n      type: object\n      properties:\n        stage: { type: string, enum: [replan] }\n      required: [stage]\n`
    );
    return {
      file: `${name}.json`,
      sourceInstanceId: name,
      binding: {
        bindingId: name,
        bindingRevision: null,
        hostId: 'host',
        runAsUserId: 'operator',
        resource: 'r',
        overlap: 'queue' as const,
        launch: {
          cwd: root,
          discoveryCwd: source,
          workflowName: name,
          inputs: {},
          isolation: { kind: 'default' as const },
        },
      },
    };
  };

  const stops = await runEndedStops([], [await fireOnly('alpha'), await fireOnly('beta')], deps);

  expect(stops.map(stop => stop.workflow).sort()).toEqual(['alpha', 'beta']);
});
