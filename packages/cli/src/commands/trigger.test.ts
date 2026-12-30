import { describe, expect, test } from 'bun:test';
import { fireItemKey, fireItemWithoutInstall } from '@archon/core/workflows/fire-binding';
import type { StartBindingInspection } from '@archon/workflows/resource-start-store';
import {
  resourceStartBindingIntentSchema,
  triggerConfigSchema,
} from '@archon/workflows/schemas/resource-start';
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

  test('refuses priority on no item, and a file that needs an ended run', async () => {
    await expect(
      fireItemWithoutInstall({ ...rule, eventInputs, noItem: true, priority: true })
    ).rejects.toThrow('--priority needs an item');
    const ended = { ...unmapped, on: { runEnded: { checkout: 'continue' } } } as never;
    await expect(fireItemWithoutInstall({ ...file(ended), eventInputs })).rejects.toThrow(
      'on.runEnded.checkout'
    );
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
