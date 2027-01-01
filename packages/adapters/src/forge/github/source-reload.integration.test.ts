/**
 * One observer over the owned event files and this GitHub source plugin, while those files
 * change under it: what it reads next, what it does not read or start again, and what it says
 * of a wait whose deadline has passed. The forge, the receipts and the clock are fixtures.
 */
import { describe, expect, test } from 'bun:test';
import { mkdtempSync } from 'node:fs';
import { readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { unrecorded, writeEventFiles } from '@archon/core/workflows/event-files.test-fixture';
import {
  createEventSet,
  type EventSetHost,
  type EventSetSnapshot,
} from '@archon/core/workflows/event-set';
import {
  createItemWaitObserver,
  createWebhookSourceHost,
} from '@archon/core/workflows/source-plugins';
import { trackTempRoots } from '@archon/paths/test-utils';
import type { StoredItemWait } from '@archon/workflows/schemas/item-wait';
import type { SourceReceiptAcceptance } from '@archon/workflows/schemas/resource-start';
import type { ConfiguredBinding, SourceChange } from '@archon/workflows/webhook-source-plugin';
import { bundledSourcePlugins } from '../../sources/bundled';

const trackTempRoot = trackTempRoots();
const repo = { host: 'github.com', path: 'owner/repo' };
const HEAD = 'c'.repeat(40);
const START = Date.now();

/** A binding of `over`, starting workflow `stage`. */
const binding = (
  bindingId: string,
  over: Record<string, unknown>,
  settings?: ConfiguredBinding['settings']
): ConfiguredBinding => ({
  binding: {
    bindingId,
    ...{ hostId: 'host', runAsUserId: 'operator', resource: 'repo', overlap: 'queue' },
    launch: { cwd: '/srv/repo', workflowName: 'stage', inputs: {}, isolation: { kind: 'default' } },
    inputMapping: {},
    ...over,
  },
  ...(settings && { settings }),
});

/** Starts on `label`. */
const onLabel = (bindingId: string, label: string, settings?: ConfiguredBinding['settings']) =>
  binding(
    bindingId,
    {
      selector: {
        kind: 'label.changed',
        actions: ['added'],
        repository: repo,
        predicates: [{ field: 'label.name', equals: label }],
      },
      item: { field: 'subject.number', prefix: 'issue-' },
    },
    settings
  );

const waking = (bindingId: string, kind: string, wait: string, about: string) =>
  binding(bindingId, {
    selector: { kind, actions: [kind === 'checks.settled' ? 'settled' : 'submitted'] },
    wake: { workflow: 'host', wait, about: { field: about } },
  });

async function watching(bindings: ConfiguredBinding[], waits: Partial<StoredItemWait>[] = []) {
  const directory = join(trackTempRoot(mkdtempSync(join(tmpdir(), 'archon-reload-'))), 'events');
  const add = (more: ConfiguredBinding[], sourceInstanceId = 'github') =>
    writeEventFiles(
      [
        {
          sourceInstanceId,
          module: 'archon:github',
          config: { version: 1, host: 'github.com', webhookSecretEnv: 'UNSET' },
          observe: { everySeconds: 180 },
          bindings: more,
        },
      ],
      directory
    );
  const files = await add(bindings);

  const receipts = new Map<string, SourceReceiptAcceptance>();
  const bells: { sourceInstanceId: string; change: SourceChange; ringId: string }[] = [];
  /** Issues by number, with the event that added each label, and who added it. */
  const labelled = new Map<number, { label: string; event: string; login: string; at: string }>();
  const reads: string[] = [];
  const limit = { reached: false };
  const refuse = async (): Promise<never> => {
    throw new Error('no such read expected');
  };
  const events = createEventSet({ host: 'wake', bundled: bundledSourcePlugins, directory });
  const observer = createItemWaitObserver({
    record: unrecorded,
    sources: createWebhookSourceHost(events, {
      acceptReceipt: async input => {
        const deliveryId = input.receipt.deliveryId ?? input.receipt.id;
        const replay = receipts.has(deliveryId);
        if (!replay) receipts.set(deliveryId, input);
        return { receiptId: deliveryId, replay };
      },
      isKnownUser: async () => true,
      hasDeliveryReceipt: async (_source, deliveryId) => receipts.has(deliveryId),
      bells: { ring: async () => undefined, recent: async () => bells },
      getReceipt: async id => {
        const found = [...receipts.values()].find(({ receipt }) => receipt.id === id);
        return found
          ? {
              ...found.receipt,
              ...{ itemKey: null, retries: null, firedSource: null, reason: null },
              ...{ outcome: found.outcome, bindings: [], damagedBindings: [] },
            }
          : null;
      },
    }),
    store: {
      recordItemWaitReason: async () => undefined,
      listOpenItemWaits: async () =>
        waits.map((wait, index) => ({
          ...{ id: `wait-${String(index)}`, itemId: 'item', runId: 'run', position: index },
          ...{ workflowName: 'host', event: 'checks', about: HEAD, closed: null },
          subject: { kind: 'pr' as const, number: 7 },
          sinceCommit: null,
          cannotEndReason: null,
          openedAt: new Date(START).toISOString(),
          deadlineAt: new Date(START - 60_000).toISOString(),
          ...wait,
        })),
      getItem: (async () => ({ key: 'pr-7' })) as never,
      getWorkflowRun: (async () => ({ codebase_id: 'project' })) as never,
      getCodebase: (async () => ({
        repository_url: 'https://github.com/owner/repo',
        default_cwd: '/srv/repo',
      })) as never,
    },
    forge: {
      ...{ commitChecks: refuse, branchChecks: refuse, prReviews: refuse, issuesOpened: refuse },
      prChecks: async ({ number }) => {
        reads.push(`checks ${String(number)}`);
        throw new Error('the checks do not matter here');
      },
      issuesWithLabel: async ({ label }) => {
        reads.push(`list ${label}`);
        if (limit.reached) throw Object.assign(new Error('slow down'), { kind: 'rate_limited' });
        return {
          repo,
          label,
          items: [...labelled]
            .filter(([, entry]) => entry.label === label)
            .map(([number, { at }]) => ({
              ref: { repo, number },
              kind: 'issue' as const,
              url: `https://github.com/owner/repo/issues/${String(number)}`,
              state: 'open' as const,
              updatedAt: at,
            })),
        };
      },
      labelAdded: async ({ kind, number, label }) => {
        reads.push(`added ${String(number)}`);
        const { event = '', login = '', at = '' } = labelled.get(number) ?? {};
        return {
          subject: { kind, ref: { repo, number } },
          name: label,
          added: { id: event, at, actor: { host: 'github.com', id: login, login, type: 'user' } },
        };
      },
    },
  });
  return {
    directory,
    files,
    add,
    events,
    reads,
    bells,
    limit,
    /** A pass `seconds` after the first; what it reported. */
    pass: (seconds: number) => observer.pass(new Date(START + seconds * 1000)),
    /** An issue labelled before anything was observed, or `later` than that. */
    label: (number: number, label: string, later = true, login = 'maintainer') =>
      labelled.set(number, {
        ...{ label, login, event: `event-${String(number)}` },
        at: new Date(START + (later ? 60_000 : -60_000)).toISOString(),
      }),
    /** The starts recorded, by binding and issue. */
    starts: () =>
      [...receipts.values()].flatMap(({ outcome, bindings: started }) =>
        outcome === 'matched'
          ? started.map(({ bindingId, itemKey }) => `${bindingId} ${itemKey ?? ''}`)
          : []
      ),
    set: async (file: string | undefined, change: object) => {
      const document = JSON.parse(await readFile(file ?? '', 'utf8')) as object;
      await writeFile(file ?? '', JSON.stringify({ ...document, ...change }));
    },
  };
}

describe('event files changed while an observer runs', () => {
  test('a binding added is first seen on the next pass, before the interval, and then starts work', async () => {
    const watch = await watching([onLabel('intake', 'factory')]);
    watch.label(1, 'factory', false);
    watch.label(2, 'urgent', false);
    await watch.pass(0);
    await watch.add([onLabel('hotfix', 'urgent')]);
    await watch.pass(5);
    expect(watch.reads.filter(read => read.startsWith('list'))).toEqual([
      'list factory',
      'list urgent',
      'list factory',
    ]);
    // Both labels were there before their binding was first seen.
    expect(watch.starts()).toEqual([]);
    watch.label(3, 'urgent');
    await watch.pass(185);
    expect(watch.starts()).toEqual(['hotfix issue-3']);
  });

  test('a change to one binding reads no label add again and starts nothing twice', async () => {
    const watch = await watching([onLabel('intake', 'factory'), onLabel('hotfix', 'urgent')]);
    await watch.pass(0);
    watch.label(3, 'factory');
    await watch.pass(180);
    expect(watch.starts()).toEqual(['intake issue-3']);

    watch.reads.length = 0;
    await watch.set(watch.files.hotfix, { settings: { labellers: ['maintainer'] } });
    await watch.pass(185);
    // Listed again on the new set; issue 3 did not change, so its add is not asked for.
    expect(watch.reads).toEqual(['list urgent', 'list factory']);
    expect(watch.starts()).toEqual(['intake issue-3']);
  });

  test("a user's label and labellers decide what starts, over the binding's own label", async () => {
    const chosen = { label: 'ship-it', labellers: ['Maintainer'] };
    const watch = await watching([onLabel('intake', 'factory', chosen)]);
    await watch.pass(0);
    watch.label(1, 'factory');
    watch.label(2, 'ship-it');
    watch.label(3, 'ship-it', true, 'stranger');
    await watch.pass(180);
    expect(watch.starts()).toEqual(['intake issue-2']);

    // The pack's part is generated again, without the choice: `event add` keeps the settings.
    const { binding: generated } = onLabel('intake', 'factory');
    await watch.set(watch.files.intake, { binding: { ...generated, resource: 'renamed' } });
    watch.label(4, 'ship-it');
    await watch.pass(185);
    expect(watch.starts()).toEqual(['intake issue-2', 'intake issue-4']);
  });

  test('a binding that stops loading keeps starting work as it last did, and is named', async () => {
    const watch = await watching([onLabel('intake', 'factory'), onLabel('hotfix', 'urgent')]);
    await watch.pass(0);
    await watch.set(watch.files.intake, { binding: { bindingId: 'intake', selector: 'label' } });
    watch.label(3, 'factory');
    watch.label(4, 'urgent');
    await watch.pass(180);
    expect(watch.starts()).toEqual(['hotfix issue-4', 'intake issue-3']);
    expect(watch.events.current.faults).toMatchObject([
      { file: watch.files.intake, reason: expect.stringContaining('binding.selector') },
    ]);
  });

  test('a removed binding starts nothing more', async () => {
    const watch = await watching([onLabel('intake', 'factory'), onLabel('hotfix', 'urgent')]);
    await watch.pass(0);
    await rm(watch.files.intake ?? '');
    watch.label(3, 'factory');
    watch.label(4, 'urgent');
    await watch.pass(180);
    expect(watch.starts()).toEqual(['hotfix issue-4']);
  });

  test('a delivery rung before a change is still read, and its start is made once', async () => {
    const watch = await watching([onLabel('intake', 'factory')]);
    await watch.pass(0);
    const change = { kind: 'label' as const, repo, label: 'factory' };
    watch.bells.push({ sourceInstanceId: 'github', change, ringId: 'ring-1' });
    await watch.pass(10);
    await watch.add([onLabel('hotfix', 'urgent')]);
    // The change polls at once, before the label shows: only the read still owed finds it.
    await watch.pass(11);
    watch.label(3, 'factory');
    for (const second of [12, 13, 14, 15, 16, 17]) await watch.pass(second);
    expect(watch.starts()).toEqual(['intake issue-3']);
  });

  test('a change does not cut short the wait a rate limit asked for', async () => {
    const watch = await watching([onLabel('intake', 'factory')]);
    watch.limit.reached = true;
    await watch.pass(0);
    watch.limit.reached = false;
    await watch.add([onLabel('hotfix', 'urgent')]);
    await watch.pass(5);
    expect(watch.reads).toEqual(['list factory']);
  });
});

describe('a source that takes deliveries and does not observe', () => {
  const closed = binding('closed', {
    selector: { kind: 'pr.lifecycle', actions: ['closed'], repository: repo },
  });
  const install = async (observe?: { everySeconds: number }) => {
    const directory = join(trackTempRoot(mkdtempSync(join(tmpdir(), 'archon-reload-'))), 'events');
    const add = (bindings: ConfiguredBinding[]) =>
      writeEventFiles(
        [
          {
            ...{ sourceInstanceId: 'github', module: 'archon:github', bindings },
            config: { version: 1, host: 'github.com', webhookSecretEnv: 'UNSET' },
            ...(observe && { observe }),
          },
        ],
        directory
      );
    const load = (host: EventSetHost) =>
      createEventSet({ host, bundled: bundledSourcePlugins, directory });
    /** Takes `observe` out of the source's file, as an editor does. */
    const stopObserving = async (): Promise<string> => {
      const file = join(directory, 'sources', 'github.json');
      const { observe: _observe, ...rest } = JSON.parse(await readFile(file, 'utf8'));
      await writeFile(file, JSON.stringify(rest));
      return file;
    };
    return { add, load, stopObserving };
  };
  const running = ({ sources }: EventSetSnapshot) =>
    sources.flatMap(({ descriptions }) => descriptions.map(({ bindingId }) => bindingId));

  // A wake runs no source that does not observe, and still says what is wrong with its bindings.
  test.each([
    ['read', ['closed']],
    ['wake', []],
  ] as const)('refuses only the binding a read must start, on a %s', async (host, kept) => {
    const { add, load } = await install();
    await add([closed]);
    const set = load(host);
    expect(await set.refresh()).toMatchObject({ faults: [] });
    expect(running(set.current)).toEqual([...kept]);
    const { intake } = await add([onLabel('intake', 'factory')]);
    for (const next of [await set.refresh(), await load(host).refresh()]) {
      expect(running(next)).toEqual([...kept]);
      expect(next.faults).toMatchObject([
        { file: intake, reason: expect.stringContaining('event source set github --every 180') },
      ]);
    }
  });

  test.each(['read', 'wake'] as const)(
    'is itself at fault on a %s when it stops observing under a binding that needs it, and runs on',
    async host => {
      const { add, load, stopObserving } = await install({ everySeconds: 180 });
      await add([closed, onLabel('intake', 'factory')]);
      const set = load(host);
      await set.refresh();
      const file = await stopObserving();
      const next = await set.refresh();
      expect(next.sources).toMatchObject([{ everySeconds: 180 }]);
      expect(running(next)).toEqual(['closed', 'intake']);
      expect(next.files.find(seen => seen.file === file)?.state).toBe('last_good');
      expect(next.faults).toMatchObject([
        { file, reason: expect.stringContaining("'intake': binding: ") },
      ]);
    }
  );

  test('leaves a wake without fault when no binding needs it to observe', async () => {
    const { add, load, stopObserving } = await install({ everySeconds: 180 });
    await add([closed]);
    const set = load('wake');
    expect(running(await set.refresh())).toEqual(['closed']);
    await stopObserving();
    const next = await set.refresh();
    expect(next).toMatchObject({ sources: [], faults: [] });
    expect(next.files.map(({ state }) => state)).toEqual(['unused', 'unused']);
  });
});

test('a wait past its deadline is reported once, for the source whose binding wakes it, and a settled-check wait is still read', async () => {
  const watch = await watching(
    [waking('reviewed', 'review.changed', 'review', 'review.commit')],
    [{ event: 'review' }, { event: 'checks' }]
  );
  await watch.add([waking('settled', 'checks.settled', 'checks', 'checks.revision')], 'second');
  const [first, second] = await watch.pass(0);
  expect(first).toMatchObject({
    source: 'github',
    unserved: [
      {
        wait: { workflowName: 'host', event: 'review', itemKey: 'pr-7' },
        reason: expect.stringContaining('polling stopped'),
      },
    ],
  });
  // GitHub sends no event when checks settle, so its plugin keeps that wait read.
  expect(second).toMatchObject({ source: 'second', waits: 1, unserved: [] });
  expect(watch.reads).toEqual(['checks 7']);

  await watch.set(watch.files.reviewed, { settings: {} });
  const later = await watch.pass(200);
  expect(later.flatMap(({ unserved }) => unserved)).toEqual([]);
});
