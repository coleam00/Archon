import { afterEach, describe, expect, test } from 'bun:test';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fireItemKey } from '@archon/core/workflows/fire-binding';
import { getTriggerHostPath } from '@archon/paths/archon-paths';
import { trackTempRoots } from '@archon/paths/test-utils';
import type { StartBindingInspection } from '@archon/workflows/resource-start-store';
import {
  resourceStartBindingIntentSchema,
  triggerConfigSchema,
} from '@archon/workflows/schemas/resource-start';
import { createScratchWorkflowHost } from '../test-support/workflow-store';
import { refusedBindingsOf, triggerCommand } from './trigger';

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

describe('the refused bindings trigger list offers a retry for', () => {
  const refused = (receiptId: string, retriedBy: string | null): StartBindingInspection => ({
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
    requestStatus: null,
    disposition: null,
    retriedBy,
  });

  test('offers no retry on a refusal a retry already took on, and names that retry', () => {
    expect(refusedBindingsOf('r-1', [refused('r-1', 'r-2')])).toMatchObject([
      { bindingId: 'b-1', retry: null, retriedBy: 'r-2' },
    ]);
  });

  test('offers the retry on the newest refusal in the chain', () => {
    expect(refusedBindingsOf('r-2', [refused('r-2', null)])).toMatchObject([
      {
        bindingId: 'b-1',
        retry: 'archon trigger retry --receipt r-2 --binding b-1',
        retriedBy: null,
      },
    ]);
  });
});

describe('trigger add and remove', () => {
  const tempRoots = trackTempRoots();
  const previousHome = process.env.ARCHON_HOME;
  afterEach(() => {
    if (previousHome === undefined) delete process.env.ARCHON_HOME;
    else process.env.ARCHON_HOME = previousHome;
  });

  test('remembers the host the file names, so its removal later is judged here', async () => {
    const root = tempRoots(await mkdtemp(join(tmpdir(), 'archon-trigger-add-')));
    process.env.ARCHON_HOME = join(root, 'home');
    const file = join(root, 'stage.json');
    await writeFile(
      file,
      JSON.stringify({
        version: 1,
        sourceInstanceId: 'fire',
        binding: { ...binding, hostId: 'elsewhere' },
      })
    );
    await triggerCommand(await createScratchWorkflowHost(tempRoots), 'add', [file], {});

    const kept = JSON.parse(await readFile(getTriggerHostPath(), 'utf8')) as {
      fileHostIds: string[];
    };
    expect(kept.fileHostIds).toEqual(['elsewhere']);
  });

  test('remove remembers the host of a file no command has read before it unlinks it', async () => {
    const root = tempRoots(await mkdtemp(join(tmpdir(), 'archon-trigger-remove-')));
    process.env.ARCHON_HOME = join(root, 'home');
    await mkdir(join(root, 'home', 'triggers'), { recursive: true });
    // An older Archon wrote the host file and placed the trigger file.
    await writeFile(
      getTriggerHostPath(),
      JSON.stringify({ hostId: 'machine', adoptedHostIds: [] })
    );
    await writeFile(
      join(root, 'home', 'triggers', 'stage.json'),
      JSON.stringify({
        version: 1,
        sourceInstanceId: 'fire',
        binding: { ...binding, hostId: 'elsewhere' },
      })
    );
    await triggerCommand(await createScratchWorkflowHost(tempRoots), 'remove', ['proof'], {});

    const kept = JSON.parse(await readFile(getTriggerHostPath(), 'utf8')) as {
      fileHostIds: string[];
    };
    expect(kept.fileHostIds).toEqual(['elsewhere']);
  });
});
