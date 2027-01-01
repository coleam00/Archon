import { describe, expect, test } from 'bun:test';
import {
  FireRefusedError,
  fireItemKey,
  fireItemWithoutInstall,
} from '@archon/core/workflows/fire-binding';
import type { StartBindingInspection } from '@archon/workflows/resource-start-store';
import {
  resourceStartBindingIntentSchema,
  triggerConfigSchema,
} from '@archon/workflows/schemas/resource-start';
import { CommandRefused } from '../utils/print-refusal';
import { answerFire } from './trigger-receipt';
import { refusedBindingsOf } from './trigger';

const binding = {
  bindingId: 'proof',
  bindingRevision: null,
  hostId: 'host',
  runAsUserId: 'user',
  resource: 'proof:resource',
  overlap: 'queue',
  launch: { cwd: '/project', workflowName: 'proof', inputs: {}, isolation: { kind: 'in-place' } },
};
const unmapped = triggerConfigSchema.parse({ version: 1, sourceInstanceId: 'fire', binding });
const mapped = triggerConfigSchema.parse({
  version: 1,
  sourceInstanceId: 'fire',
  binding,
  item: { field: 'number', prefix: 'issue-' },
});

/** A fire from a run on item-1, with nothing named. */
const fire = { explicit: undefined, noItem: false, recorded: false, eventInputs: { number: 7 } };
const inherited = async (): Promise<string> => 'item-1';

describe('the item a fire starts on', () => {
  test.each([
    ['inherits the firing run item', { config: unmapped }, 'item-1'],
    ['takes the mapped item over the inherited one', { config: mapped }, 'issue-7'],
    ['takes --item over the mapping', { config: mapped, explicit: 'named' }, 'named'],
    ['takes --no-item over the mapping', { config: mapped, noItem: true }, undefined],
    ['takes --no-item over the inherited item', { config: unmapped, noItem: true }, undefined],
    ['keeps a recorded delivery off the mapping', { config: mapped, recorded: true }, undefined],
  ] as const)('%s', async (_, overrides, expected) => {
    expect(await fireItemKey({ ...fire, inherited, ...overrides })).toBe(expected);
  });

  test('refuses a mapped fire whose inputs lack the field', async () => {
    await expect(
      fireItemKey({ ...fire, inherited, config: mapped, eventInputs: { other: 1 } })
    ).rejects.toThrow();
  });
});

describe('a fire whose recorded start will not run', () => {
  const store = (binding: object, run: object | null = null) =>
    ({
      deps: {
        store: {
          getStartReceipt: async () => ({
            id: 'receipt-1',
            deliveryId: 'order-1',
            reason: null,
            damagedBindings: [],
            bindings: [{ bindingId: 'proof', startId: 'start-1', error: null, ...binding }],
          }),
          listHeldStarts: async () => [],
          getWorkflowRun: async () => run,
          openRestarts: async () => new Map(),
          findAdoptingRuns: async () => [],
          listEventsForRuns: async () => new Map(),
        },
      },
    }) as unknown as Parameters<typeof answerFire>[0];

  test.each([
    ['withdrawn', { status: 'complete', withdrawn: true }, 'was withdrawn, so nothing runs'],
    ['replaced', { status: 'complete', replaced: { by: 'run-9' } }, 'archon workflow get run-9'],
    ['unmatched', { status: 'unmatched', error: 'no label' }, 'The cause: no label'],
  ])('is refused as %s, naming the start and its receipt', async (code, binding, message) => {
    await expect(answerFire(store(binding), 'receipt-1')).rejects.toMatchObject({
      refusal: {
        code,
        message: expect.stringContaining(message),
        startId: 'start-1',
        receiptId: 'receipt-1',
      },
    });
  });

  test('is a failure and no refusal when its run was cancelled', async () => {
    const admitted = { status: 'complete', disposition: { status: 'admitted', runId: 'run-1' } };
    const run = { id: 'run-1', status: 'cancelled', metadata: {} };
    const failure = await answerFire(store(admitted, run), 'receipt-1').catch(
      (error: unknown) => error
    );
    expect(failure).toBeInstanceOf(Error);
    expect(failure).not.toBeInstanceOf(CommandRefused);
    expect((failure as Error).message).toContain('Run run-1 was cancelled');
  });
});

describe('the item of a fire that has no install to read', () => {
  const file = (config: typeof unmapped) => ({ source: { file: 'fire.json', config } });
  const rule = { source: null };
  const eventInputs = { number: 7 };

  test.each([
    ['--item on a rule', { ...rule, item: 'named' }, { kind: 'key', key: 'named' }],
    ['--no-item on a rule', { ...rule, noItem: true }, { kind: 'none' }],
    ['a rule, whose mapping is unknown', { ...rule, priority: true }, { kind: 'unsettled' }],
    ['a file that maps its item', file(mapped), { kind: 'key', key: 'issue-7' }],
    ['a file that would inherit the run item', file(unmapped), { kind: 'unsettled' }],
  ] as const)('%s', async (_, fired, expected) => {
    expect(await fireItemWithoutInstall({ eventInputs, ...fired })).toEqual(expected);
  });

  test('refuses priority on no item', async () => {
    await expect(
      fireItemWithoutInstall({ ...rule, eventInputs, noItem: true, priority: true })
    ).rejects.toThrow('--priority needs an item');
  });

  /** The refusal of a fire of a file with `on`, whose launch has the fixed `inputs`. */
  const refusalOf = async (on: object, inputs: object = {}): Promise<FireRefusedError> => {
    const launch = { ...binding.launch, inputs, isolation: { kind: 'default' } };
    const config = triggerConfigSchema.parse({
      version: 1,
      sourceInstanceId: 'fire',
      binding: { ...binding, launch },
      on,
    });
    const refusal = await fireItemWithoutInstall({ ...file(config), eventInputs }).catch(
      (error: unknown) => error
    );
    if (!(refusal instanceof FireRefusedError)) throw new Error('The fire was not refused');
    expect(refusal.code).toBe('fire_refused');
    return refusal;
  };
  const ended = { workflowName: 'check', outcome: 'return', checkout: 'ended-run' };

  test('a refused run-ended rule names each input it gives the stage and where to read it', async () => {
    const inputs = {
      issue: { input: 'number' },
      answers: { item: 'answers' },
      returned: { result: '' },
    };
    const { message } = await refusalOf(
      { runEnded: { ...ended, inputs } },
      { repo_host: 'fixed.example', issue: 'replaced by the mapped one' }
    );
    for (const part of [
      'on.runEnded.checkout',
      'issue: metadata.inputs.number in archon workflow get <ended-run-id> --json',
      'returned: terminal_record.returns.value in archon workflow get <ended-run-id> --json',
      'answers: the answers in archon workflow runs --item <key> --json',
      'repo_host: binding.launch.inputs',
    ])
      expect(message).toContain(part);
    expect(message).not.toContain('fixed.example');
    expect(message.split('issue: ')).toHaveLength(2);
  });

  test('a refused asks-settled or run-failed rule reads its values from its own run', async () => {
    const asks = await refusalOf({
      asksSettled: {
        workflowName: 'check',
        settled: 'answered',
        checkout: 'asking-run',
        inputs: { returned: { result: '/verdict' }, set: { answers: true } },
      },
    });
    expect(asks.message).toContain('on.asksSettled.checkout');
    expect(asks.message).toContain(
      "'/verdict' in terminal_record.returns.value in archon workflow get <asking-run-id> --json"
    );
    expect(asks.message).toContain('whose runId is <asking-run-id>');
    const failed = await refusalOf({
      runFailed: {
        workflowName: 'check',
        checkout: 'ended-run',
        inputs: { issue: { input: 'issue' } },
      },
    });
    expect(failed.message).toContain('on.runFailed.checkout');
    expect(failed.message).toContain(
      'metadata.inputs.issue in archon workflow get <failed-run-id> --json'
    );
  });

  test('a refused rule that gives the stage no inputs asks for none', async () => {
    expect((await refusalOf({ runEnded: ended })).message).not.toContain('--input');
  });
});

describe('the refused bindings trigger list offers a retry for', () => {
  const refused = (receiptId: string, retriedBy: string | null): StartBindingInspection => ({
    startId: `start-of-${receiptId}`,
    codebaseId: null,
    receiptId,
    bindingId: 'b-1',
    bindingRevision: 'rev',
    hostId: 'host',
    status: 'rejected',
    ownerId: null,
    error: 'launch_preparation_failed',
    forgeRefusal: null,
    intent: resourceStartBindingIntentSchema.parse({
      bindingId: 'b-1',
      bindingRevision: 'rev',
      hostId: 'host',
      runAsUserId: 'user',
      resource: 'repo',
      overlap: 'queue',
      launch: { cwd: '/p', workflowName: 'review', inputs: {}, isolation: { kind: 'default' } },
    }),
    refusal: { reason: 'workflow_unknown' },
    requestId: null,
    requestStatus: null,
    disposition: null,
    withdrawn: false,
    retriedBy,
  });

  test('offers no retry on a refusal a retry already took on, and names that retry', () => {
    expect(refusedBindingsOf([refused('r-1', 'r-2')])).toMatchObject([
      { bindingId: 'b-1', retry: null, retriedBy: 'r-2' },
    ]);
  });

  test('offers the retry on the newest refusal in the chain', () => {
    expect(refusedBindingsOf([refused('r-2', null)])).toMatchObject([
      {
        startId: 'start-of-r-2',
        bindingId: 'b-1',
        retry: 'archon start retry --start start-of-r-2',
        retriedBy: null,
      },
    ]);
  });
});
