/**
 * What an observer reads between its polls: driven a second at a time on a clock of its own,
 * as the server and `wake --watch` drive it, over a source that counts its reads.
 */
import { describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { trackTempRoots } from '@archon/paths/test-utils';
import type { StoredItemWait } from '@archon/workflows/schemas/item-wait';
import type { SourceChange } from '@archon/workflows/webhook-source-plugin';
import type { SourceBell } from './doorbell';
import type { SourceReads } from './named-reads';
import { unrecorded } from './event-files.test-fixture';
import {
  createItemWaitObserver,
  type ObservedSourceReport,
  type ObservingSource,
} from './source-plugins';

const trackTempRoot = trackTempRoots();
const HEAD = 'a'.repeat(40);
const repo = { host: 'github.com', path: 'owner/repo' };
const commit = (revision = HEAD): SourceChange => ({ kind: 'commit', repo, revision });
const factory = { bindingId: 'intake', repo, label: 'factory' };
const START = Date.parse('2026-01-01T00:00:00Z');

function install(
  options: { rings?: boolean; labels?: (typeof factory)[]; checkout?: string } = {}
) {
  let second = 0;
  let queries = 0;
  const waits: StoredItemWait[] = [];
  const bells = new Map<string, SourceBell>();
  /** What the source was handed, with the second it was. */
  const handed: ({ at: number } & SourceReads)[] = [];
  const reports: ObservedSourceReport[] = [];
  const source = {
    /** Runs in place of the forge read; may meet a wait, ring, or fail. */
    read: async (): Promise<void> => undefined,
  };
  const refuse = async (): Promise<never> => {
    throw new Error('no such read expected');
  };
  const forge: ObservingSource = {
    sourceInstanceId: 'forge',
    everySeconds: 180,
    version: 'v1',
    plugin: { receive: async () => ({ status: 'rejected', reason: 'unauthenticated' }) },
    bindings: [],
    descriptions: [
      {
        bindingId: 'host-wait',
        event: 'checks',
        workflow: 'host',
        cwd: '/tmp/repo',
        reads: [{ kind: 'wait' }],
        delivered: false,
        wake: { workflow: 'host', wait: 'checks' },
      },
    ],
    refused: [],
    labels: options.labels ?? [],
    openedIssues: [],
    unservedBindings: [],
    ...(options.rings === false ? {} : { bells: { remoteAliases: {} } }),
  };
  const set = { sources: [forge], files: [], faults: [] };
  const observer = createItemWaitObserver({
    record: unrecorded,
    sources: {
      hasSource: () => true,
      receive: async () => 'accepted',
      ring: async () => 'rung',
      events: { current: set, refresh: async () => set },
      get observing() {
        return [forge];
      },
      recentBells: async () => {
        queries += 1;
        return [...bells.values()];
      },
      observe: async (_source, reads, forge) => {
        handed.push({ at: second, ...reads });
        for (const { remote, about } of reads.waits)
          if (typeof about === 'string')
            await forge.commitChecks({ remote: remote ?? '', revision: about });
        for (const { label } of reads.labels) await forge.issuesWithLabel({ repo, label });
        return {
          admitted: [],
          conflicts: 0,
          unserved: [],
          rejected: [],
          failedWaits: [],
          failures: [],
        };
      },
    },
    store: {
      listOpenItemWaits: async () => {
        queries += 1;
        return waits.filter(wait => wait.closed === null);
      },
      recordItemWaitReason: async () => undefined,
      getItem: (async () => ({ key: 'pr-7' })) as never,
      getWorkflowRun: (async () => ({ codebase_id: 'project' })) as never,
      getCodebase: (async () => ({
        repository_url: 'https://github.com/owner/repo.git',
        default_cwd: options.checkout ?? '/nonexistent/checkout',
      })) as never,
    },
    forge: {
      commitChecks: async () => {
        await source.read();
        return {} as never;
      },
      issuesWithLabel: async () => {
        await source.read();
        return { repo, label: 'factory', items: [] } as never;
      },
      branchChecks: refuse,
      prReviews: refuse,
      prChecks: refuse,
      labelAdded: refuse,
      issuesOpened: refuse,
    },
  });
  const now = () => new Date(START + second * 1000);
  const pass = async () => {
    const made = await observer.pass(now());
    reports.push(...made);
  };
  return {
    waits,
    handed,
    reports,
    source,
    queries: () => queries,
    reads: () => handed.map(({ at }) => at),
    open: (id: string, over: Partial<StoredItemWait> = {}) => {
      const wait: StoredItemWait = {
        id,
        itemId: 'item-1',
        runId: 'run-1',
        workflowName: 'host',
        position: 0,
        event: 'checks',
        about: HEAD,
        subject: null,
        sinceCommit: null,
        cannotEndReason: null,
        openedAt: '2026-01-01T00:00:00.000Z',
        deadlineAt: '2027-01-01T00:00:00.000Z',
        closed: null,
        ...over,
      };
      waits.push(wait);
      return wait;
    },
    ring: (change: SourceChange) =>
      bells.set(JSON.stringify(change), {
        sourceInstanceId: 'forge',
        change,
        ringId: crypto.randomUUID(),
      }),
    pass,
    rung: () => observer.rung(now()),
    /** Let `seconds` go by, asking each second and passing only when a read is due. */
    async tick(seconds: number, each?: () => void) {
      for (let passed = 0; passed < seconds; passed++) {
        second += 1;
        each?.();
        if (await observer.rung(now())) await pass();
      }
    },
  };
}

const met = (wait: StoredItemWait): void => {
  wait.closed = { as: 'withdrawn', at: '2026-01-01T00:00:00.000Z' };
};

describe('a rung read', () => {
  test('a burst for one commit is one read and one follow-up', async () => {
    const forge = install();
    forge.open('wait-1');
    await forge.pass();
    for (let delivery = 0; delivery < 50; delivery++) forge.ring(commit());
    await forge.tick(60);
    // Heard at 1, read when its two-second window ends, and once more three seconds later.
    expect(forge.reads()).toEqual([0, 3, 6]);
    expect(forge.reports.map(report => [report.cause, report.reads])).toEqual([
      ['interval', 1],
      ['event', 1],
      ['event', 1],
    ]);
  });

  test('a steady burst neither puts the read off nor makes more than one for each window', async () => {
    const forge = install();
    forge.open('wait-1');
    await forge.pass();
    await forge.tick(20, () => forge.ring(commit()));
    await forge.tick(20);
    const reads = forge.reads().slice(1);
    expect(reads[0]).toBe(3);
    expect(reads.length).toBeLessThanOrEqual(20 / 2 + 1);
  });

  test('a delivery during a read causes one more after it, and a met wait no other', async () => {
    const forge = install();
    const wait = forge.open('wait-1');
    await forge.pass();
    forge.ring(commit());
    await forge.tick(5);
    // It rings during the follow-up at 6, after which nothing more would be owed.
    let asked: boolean | undefined;
    forge.source.read = async () => {
      forge.source.read = async () => met(wait);
      forge.ring(commit());
      asked = await forge.rung();
    };
    await forge.tick(60);
    expect(asked).toBe(false);
    expect(forge.reads()).toEqual([0, 3, 6, 9]);
  });

  test('covers only what the change names, and leaves the poll where it was', async () => {
    const forge = install({ labels: [factory, { ...factory, label: 'urgent' }] });
    forge.open('wait-1');
    forge.open('wait-2', { runId: 'run-2', about: 'b'.repeat(40) });
    await forge.pass();
    forge.ring({ kind: 'label', repo: { ...repo, path: 'Owner/Repo' }, label: 'Factory' });
    await forge.tick(3);
    forge.ring(commit('b'.repeat(40)));
    await forge.tick(10);
    const events = forge.handed.slice(1);
    expect(events.map(({ waits, labels }) => [waits.map(w => w.runId), labels])).toEqual([
      [[], [factory]],
      // The label's follow-up falls due with the commit's first read.
      [['run-2'], [factory]],
      [['run-2'], []],
    ]);
    await forge.tick(166);
    expect(forge.handed).toHaveLength(4);
    await forge.pass();
    expect(forge.handed).toHaveLength(4);
    await forge.tick(1);
    await forge.pass();
    expect(forge.handed.at(-1)).toMatchObject({ at: 180, labels: [{}, {}], waits: [{}, {}] });
  });

  test('a change that names nothing open here reads nothing and reports nothing', async () => {
    const checkout = trackTempRoot(await mkdtemp(join(tmpdir(), 'archon-event-reads-')));
    execFileSync('git', ['-C', checkout, 'init', '-q']);
    const forge = install({ checkout });
    forge.open('wait-1');
    await forge.pass();
    forge.ring(commit('d'.repeat(40)));
    forge.ring({ kind: 'commit', repo: { ...repo, path: 'other/repo' }, revision: HEAD });
    forge.ring({ kind: 'opened-issues', repo });
    await forge.tick(30);
    expect(forge.reads()).toEqual([0]);
    expect(forge.reports).toHaveLength(1);
  });

  test('a wait past its deadline is read when a delivery names it, as one that is not', async () => {
    const forge = install();
    forge.open('wait-1', { deadlineAt: '2025-01-01T00:00:00.000Z' });
    await forge.pass();
    expect(forge.handed).toEqual([]);
    forge.ring(commit());
    await forge.tick(3);
    expect(forge.handed.map(({ waits }) => waits.map(wait => wait.pastDeadline))).toEqual([
      [undefined],
    ]);
  });

  test('waits for the first poll, and for a source that is backing off', async () => {
    const forge = install();
    forge.open('wait-1');
    forge.ring(commit());
    await forge.tick(10);
    expect(forge.reads()).toEqual([]);
    forge.source.read = async () => {
      forge.source.read = async () => undefined;
      throw Object.assign(new Error('slow down'), { kind: 'rate_limited' });
    };
    await forge.pass();
    // The first pause is one interval, 180 seconds from the poll at 10.
    forge.ring(commit());
    await forge.tick(179);
    expect(forge.reads()).toEqual([10]);
    await forge.tick(1);
    expect(forge.reads()).toEqual([10, 190]);
  });
});

describe('a wait that just opened', () => {
  test('is read once, with no delivery to say so', async () => {
    const forge = install();
    forge.open('wait-1');
    await forge.pass();
    // The second reads the same as the first but for its id, and each counts as seen.
    forge.open('wait-2', { about: 'b'.repeat(40) });
    forge.open('wait-3', { about: 'b'.repeat(40) });
    await forge.tick(60);
    expect(forge.handed.slice(1).map(({ at, waits }) => [at, waits.map(w => w.about)])).toEqual([
      [1, ['b'.repeat(40)]],
    ]);
  });
});

test('a source whose deliveries ring nothing asks the store nothing between its polls', async () => {
  const forge = install({ rings: false });
  forge.open('wait-1');
  await forge.pass();
  const polled = forge.queries();
  forge.ring(commit());
  forge.open('wait-2');
  await forge.tick(60);
  await forge.pass();
  expect(forge.queries()).toBe(polled);
  expect(forge.reads()).toEqual([0]);
});
