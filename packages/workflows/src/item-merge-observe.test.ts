import { describe, expect, test } from 'bun:test';
import { cliForgeResponseSchema } from '@archon/forge';
import { observeItemMerge, type ItemMergeStore } from './item-merge-observe';
import type { ForgeCliAnswer } from './run-forge-access';
import type { ItemMerge, ItemMergeReport } from './schemas/item-merge';
import type { ObservabilityEventInput } from './store';
import type { WorkflowRun } from './schemas/workflow-run';

const url = 'https://forge.test/o/r/pull/7';
const repo = { host: 'forge.test', path: 'o/r' };
const ref = { repo, number: 7 };
const commit = 'a'.repeat(40);
const mergedAt = '2026-11-30T12:00:00Z';
const item = { id: 'item-1', projectKey: 'p', key: 'order' };
const run = { id: 'run-1', item_id: item.id };
const forge = async () => ({ cliCommand: ['archon'], env: {}, cwd: '/w' });
/** The operations a run's end may ask the forge: reads only. */
const READS = ['resolve', 'pr.view'];

type PrState = 'open' | 'closed' | 'merged';

interface Fake {
  store: ItemMergeStore;
  /** The change each merge was reported of. */
  reported: string[];
  merges: ItemMerge[];
  landings: string[];
  events: ObservabilityEventInput[];
}

function fakeStore(
  options: {
    change?: string | 'unreadable' | null;
    merge?: ItemMerge;
    /** Whether the item's current change reads as merged beside `merge`. */
    currentMerged?: boolean;
    landing?: string;
    runs?: Record<string, Pick<WorkflowRun, 'id' | 'item_id' | 'started_at'>>;
  } = {}
): Fake {
  const merges: ItemMerge[] = options.merge ? [options.merge] : [];
  const landings: string[] = options.landing ? [options.landing] : [];
  const events: ObservabilityEventInput[] = [];
  const reported: string[] = [];
  const change = options.change === undefined ? url : options.change;
  const runs = options.runs ?? {
    'earlier-run': {
      id: 'earlier-run',
      item_id: item.id,
      started_at: new Date('2026-11-29T10:00:00Z'),
    },
  };
  const store: ItemMergeStore = {
    getItem: async id => (id === item.id ? item : null),
    getItemChange: async () => {
      if (change === null) return null;
      if (change === 'unreadable')
        return { type: 'degraded', reason: 'change_unreadable', itemId: item.id };
      // Recorded by an earlier run on the item: the run that ends is seldom the one that
      // opened the pull request.
      const fromRun = { runId: 'earlier-run', nodePath: 'pr' };
      return { change, number: null, recordedAt: mergedAt, fromRun };
    },
    getItemMerge: async () => merges[0] ?? null,
    listItemPullRequests: async () =>
      new Map([
        [item.id, { url: change ?? url, number: null, merged: options.currentMerged ?? false }],
      ]),
    recordItemMerge: async (report: ItemMergeReport) => {
      reported.push(report.change);
      if (merges[0]) return { merge: merges[0], recorded: false };
      const { change: merged, commit: sha, at, via, fromRun } = report;
      merges.push({ change: merged, commit: sha, at, recordedAt: at, via, fromRun });
      return { merge: merges[0] as ItemMerge, recorded: true };
    },
    getItemLanding: async () =>
      landings[0] === undefined
        ? null
        : { branch: landings[0], recordedAt: mergedAt, fromRun: null },
    recordItemLanding: async ({ branch }) => {
      landings.unshift(branch);
      return { branch, recordedAt: mergedAt, fromRun: null };
    },
    getWorkflowRun: async id => (runs[id] as WorkflowRun | undefined) ?? null,
    createWorkflowEvent: async event => {
      events.push(event);
    },
  };
  return { store, reported, merges, landings, events };
}

/** A forge that answers each typed read, and records every operation it is asked. */
function fakeForge(
  options: {
    state?: PrState;
    subject?: 'pr' | 'issue';
    timestamps?: boolean;
    /** `absent`: a plugin released before `pr.view` reported the merge commit. */
    mergeCommit?: string | null | 'absent';
    mergedAt?: string;
    notFound?: boolean;
  } = {}
) {
  const asked: string[] = [];
  const state = options.state ?? 'merged';
  // Parsed as the host parses a plugin's answer, so an answer missing a field the contract
  // requires fails here instead of reaching the observer.
  const ok = (result: unknown): ForgeCliAnswer => ({
    response: cliForgeResponseSchema.parse({ operationId: 'op', ok: true, result }),
  });
  const mergeCommit = options.mergeCommit === undefined ? commit : options.mergeCommit;
  const pr = {
    schemaVersion: 1,
    ...ref,
    url,
    head: 'feat/x',
    base: 'dev',
    is_draft: false,
    state,
    head_repo: null,
    head_revision: null,
    base_revision: null,
    maintainer_can_modify: null,
  };
  const view = () => ({
    pr,
    title: 't',
    body: '',
    ...(options.timestamps === false
      ? {}
      : {
          timestamps: {
            created_at: '2026-11-29T12:00:00Z',
            merged_at: state === 'merged' ? (options.mergedAt ?? mergedAt) : null,
            // A close time apart from the merge time: the merge time is the one recorded.
            closed_at: state === 'open' ? null : '2026-11-30T12:00:05Z',
          },
        }),
    ...(mergeCommit === 'absent' ? {} : { merge_commit: state === 'merged' ? mergeCommit : null }),
  });
  const call = async (subcommand: string, request?: unknown): Promise<ForgeCliAnswer> => {
    asked.push(subcommand);
    if (subcommand === 'resolve') {
      const req = request as { web?: boolean } | undefined;
      return ok({
        op: 'resolve',
        value: {
          kind: 'resolved',
          forge: 'test',
          repo,
          plugin: { name: 'test', version: '1' },
          ...(req?.web === true ? { subject: { kind: options.subject ?? 'pr', number: 7 } } : {}),
        },
      });
    }
    if (subcommand === 'pr.view')
      return ok({ op: 'pr.view', value: options.notFound ? null : view() });
    throw new Error(`the observer asked the forge for ${subcommand}`);
  };
  return { call: call as unknown as NonNullable<Parameters<typeof observeItemMerge>[3]>, asked };
}

describe('observeItemMerge', () => {
  test('a change an earlier run recorded, which the forge reports merged, is recorded by the run that ends, with its commit, time and base', async () => {
    const fake = fakeStore();
    const remote = fakeForge();
    await observeItemMerge(fake.store, run, forge, remote.call);
    expect(fake.merges).toEqual([
      { change: url, commit, at: mergedAt, recordedAt: mergedAt, via: 'engine', fromRun: null },
    ]);
    expect(fake.landings).toEqual(['dev']);
    // It only reads: no operation that writes to the forge is ever asked.
    expect(remote.asked.every(op => READS.includes(op))).toBe(true);
    expect(fake.events).toEqual([
      expect.objectContaining({
        event_type: 'item_merge_observed',
        data: { change: url, outcome: 'recorded' },
      }),
    ]);
  });

  test('a landing the item already has is kept', async () => {
    const fake = fakeStore({ landing: 'release/1' });
    await observeItemMerge(fake.store, run, forge, fakeForge().call);
    expect(fake.merges).toHaveLength(1);
    expect(fake.landings).toEqual(['release/1']);
  });

  test.each(['open', 'closed'] as const)(
    'a change the forge reports %s records nothing and writes no event',
    async state => {
      const fake = fakeStore();
      const remote = fakeForge({ state });
      await observeItemMerge(fake.store, run, forge, remote.call);
      expect(fake.merges).toEqual([]);
      expect(fake.landings).toEqual([]);
      expect(fake.events).toEqual([]);
      expect(remote.asked.every(op => READS.includes(op))).toBe(true);
    }
  );

  const merge: ItemMerge = {
    change: url,
    commit: null,
    at: mergedAt,
    recordedAt: mergedAt,
    via: 'forge',
    fromRun: null,
  };

  const earlier = { ...merge, change: 'https://forge.test/o/r/pull/6' };

  test('an item with its merge and landing on record, a later change that reads as merged, no change, or a run on no item makes no forge call', async () => {
    for (const [fake, onRun] of [
      [fakeStore({ merge, landing: 'dev' }), run],
      [fakeStore({ merge: earlier, currentMerged: true }), run],
      [fakeStore({ change: null }), run],
      [fakeStore(), { id: 'child', item_id: null }],
    ] as const) {
      const remote = fakeForge();
      await observeItemMerge(fake.store, onRun, forge, remote.call);
      expect(remote.asked).toEqual([]);
      expect(fake.events).toEqual([]);
    }
  });

  test("a change proposed after an earlier one merged is read, and its merge reported under the item's own text for it", async () => {
    const change = `${url}/files`;
    const fake = fakeStore({ change, merge: earlier, landing: 'dev' });
    await observeItemMerge(fake.store, run, forge, fakeForge().call);
    expect(fake.reported).toEqual([change]);
    expect(fake.merges).toEqual([earlier]);
  });

  test("a merge of the item's change whose landing is missing gets its landing, and keeps its merge", async () => {
    const fake = fakeStore({ merge });
    await observeItemMerge(fake.store, run, forge, fakeForge().call);
    expect(fake.merges).toEqual([merge]);
    expect(fake.landings).toEqual(['dev']);
  });

  test.each([
    ['the forge names an issue', { subject: 'issue' as const }, 'not_a_pull_request'],
    ['the plugin reports no merge time', { timestamps: false }, 'no_merge_time'],
    ['the plugin reports no merge commit', { mergeCommit: 'absent' as const }, 'no_merge_commit'],
    ['the forge has no merge commit', { mergeCommit: null }, 'no_merge_commit'],
  ])('when %s nothing is recorded and the run says why', async (_, options, reason) => {
    const fake = fakeStore();
    await observeItemMerge(fake.store, run, forge, fakeForge(options).call);
    expect(fake.merges).toEqual([]);
    expect(fake.landings).toEqual([]);
    expect(fake.events).toEqual([
      expect.objectContaining({
        data: expect.objectContaining({ change: url, outcome: 'unobserved', reason }),
      }),
    ]);
  });

  test('a host with no forge path, an unreadable change or a failing store never throws', async () => {
    const noPath = fakeStore();
    await observeItemMerge(
      noPath.store,
      run,
      async () => ({ unavailable: 'no command' }),
      fakeForge().call
    );
    expect(noPath.events).toEqual([
      expect.objectContaining({ data: expect.objectContaining({ reason: 'no_forge_path' }) }),
    ]);
    const unreadable = fakeStore({ change: 'unreadable' });
    await observeItemMerge(unreadable.store, run, forge, fakeForge().call);
    expect(unreadable.events).toEqual([
      expect.objectContaining({ data: { outcome: 'unobserved', reason: 'change_unreadable' } }),
    ]);
    const failing = fakeStore();
    failing.store.recordItemMerge = async () => {
      throw new Error('database locked');
    };
    await observeItemMerge(failing.store, run, forge, fakeForge().call);
    expect(failing.events).toEqual([
      expect.objectContaining({
        data: { change: url, outcome: 'unobserved', reason: 'error', message: 'database locked' },
      }),
    ]);
    // With the store down, writing the event fails too; the run's end still goes on.
    const down = fakeStore();
    down.store.recordItemMerge = failing.store.recordItemMerge;
    down.store.createWorkflowEvent = async () => {
      throw new Error('database down');
    };
    await expect(observeItemMerge(down.store, run, forge, fakeForge().call)).resolves.toBe(
      undefined
    );
  });

  const handoffRun = {
    ...run,
    metadata: {
      checkout_handoff: {
        runId: 'earlier-run',
        branch: 'feat/x',
        commit: 'b'.repeat(40),
        lane: 'continue' as const,
      },
    },
  };
  const remoteUrl = async () => 'https://forge.test/o/r.git';

  test('when no change is recorded, a run with checkout_handoff.branch observes a merged pull request on that branch', async () => {
    const fake = fakeStore({ change: null });
    const requests: Array<{ subcommand: string; request: unknown }> = [];
    const remote = fakeForge();
    const call: Parameters<typeof observeItemMerge>[3] = async (subcommand, request, ctx) => {
      requests.push({ subcommand, request });
      return remote.call(subcommand, request, ctx);
    };
    await observeItemMerge(fake.store, handoffRun, forge, call, { remote: remoteUrl });
    expect(requests).toEqual([
      { subcommand: 'resolve', request: { remote: 'https://forge.test/o/r.git' } },
      {
        subcommand: 'pr.view',
        request: {
          selector: { kind: 'head', repo, headRepo: repo, head: 'feat/x', state: 'any' },
        },
      },
    ]);
    expect(fake.merges).toEqual([
      { change: url, commit, at: mergedAt, recordedAt: mergedAt, via: 'engine', fromRun: null },
    ]);
    expect(fake.landings).toEqual(['dev']);
    expect(fake.events).toEqual([
      expect.objectContaining({
        event_type: 'item_merge_observed',
        data: { change: url, outcome: 'recorded' },
      }),
    ]);
  });

  test('a checkout_handoff.branch lookup with no pull request or an unmerged one records nothing and writes no event', async () => {
    for (const options of [
      { notFound: true },
      { state: 'open' as const },
      { state: 'closed' as const },
    ]) {
      const fake = fakeStore({ change: null });
      const remote = fakeForge(options);
      await observeItemMerge(fake.store, handoffRun, forge, remote.call, { remote: remoteUrl });
      expect(fake.merges).toEqual([]);
      expect(fake.landings).toEqual([]);
      expect(fake.events).toEqual([]);
    }
  });

  test('a checkout_handoff.branch run with a merge already recorded or no project remote makes no forge call', async () => {
    for (const [fake, remoteOption] of [
      [fakeStore({ change: null, merge, landing: 'dev' }), remoteUrl],
      [fakeStore({ change: null }), async () => null],
    ] as const) {
      const remote = fakeForge();
      await observeItemMerge(fake.store, handoffRun, forge, remote.call, { remote: remoteOption });
      expect(remote.asked).toEqual([]);
      expect(fake.events).toEqual([]);
    }
  });

  test('an older merged pull request on a reused checkout_handoff.branch records nothing', async () => {
    for (const olderMergedAt of ['2026-11-28T09:00:00Z', '2026-11-29T10:00:00Z']) {
      const fake = fakeStore({ change: null });
      const remote = fakeForge({ mergedAt: olderMergedAt });
      await observeItemMerge(fake.store, handoffRun, forge, remote.call, { remote: remoteUrl });
      expect(fake.merges).toEqual([]);
      expect(fake.landings).toEqual([]);
      expect(fake.events).toEqual([]);
    }
  });

  test('a checkout_handoff whose source run is missing or belongs to another item makes no forge call and records nothing', async () => {
    const cases: Array<Record<string, Pick<WorkflowRun, 'id' | 'item_id' | 'started_at'>>> = [
      {},
      {
        'earlier-run': {
          id: 'earlier-run',
          item_id: 'other-item',
          started_at: new Date('2026-11-29T10:00:00Z'),
        },
      },
    ];
    for (const runs of cases) {
      const fake = fakeStore({ change: null, runs });
      const remote = fakeForge();
      await observeItemMerge(fake.store, handoffRun, forge, remote.call, { remote: remoteUrl });
      expect(remote.asked).toEqual([]);
      expect(fake.merges).toEqual([]);
      expect(fake.events).toEqual([]);
    }
  });

  test('an invalid checkout_handoff record emits an unobserved error event instead of skipping silently', async () => {
    const fake = fakeStore({ change: null });
    const remote = fakeForge();
    const invalidRun = { ...run, metadata: { checkout_handoff: { branch: '' } } };
    await observeItemMerge(fake.store, invalidRun, forge, remote.call, { remote: remoteUrl });
    expect(remote.asked).toEqual([]);
    expect(fake.merges).toEqual([]);
    expect(fake.events).toEqual([
      expect.objectContaining({
        event_type: 'item_merge_observed',
        data: expect.objectContaining({ outcome: 'unobserved', reason: 'error' }),
      }),
    ]);
  });
});
