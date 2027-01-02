/**
 * Pull requests read without a run, on both SQL stores, for a hold that waits for one or an item
 * left without an active run: what a pass reads and how often, what it records, and how a hold is
 * judged from it. The forge is a map the test edits, and the clock
 * is the test's, so a minute passes when the test says so.
 */
import { expect, test } from 'bun:test';
import { rootLogger, setLogSink } from '@archon/paths';
import { HoldRefusedError, type IWorkflowStore } from '@archon/workflows/store';
import type { PullRequestAnswer } from '@archon/workflows/pull-request-read';
import type { WorkflowStoreHarness } from '@archon/workflows/store-conformance';
import { stoppedItems } from '@archon/workflows/queue-items-without-run';
import { unmetHoldItems } from '@archon/workflows/unmet-hold-items';
import { readAwaitedPullRequests } from '../workflows/awaited-pull-requests';
import { ATTENTION_SEQUENCE_READ_SQL } from './adapters/attention-sequence-sql';
import type { IDatabase } from './adapters/types';
import { project } from './holds.conformance-harness';

type Harness = WorkflowStoreHarness & { db: IDatabase };
const byCli = { via: 'cli', by: null, byProof: null, fromRun: null } as const;
/** A little over one, as setting a condition stamps its read by the real clock. */
const MINUTE = 61_000;
const HOUR = 60 * MINUTE;
const COMMIT = 'c0ffee'.padEnd(40, '0');
const url = (number: number): string => `https://forge.test/acme/app/pull/${String(number)}`;

type State = 'open' | 'closed' | 'merged' | 'merged without its commit' | { down: string };

function answerOf(address: string, state: State): PullRequestAnswer {
  if (typeof state === 'object') return { failure: { kind: state.down, message: 'forge says no' } };
  if (state === 'open' || state === 'closed') return { state, url: address };
  const at = '2026-01-01T00:00:00.000Z';
  return {
    state: 'merged',
    url: address,
    merge:
      state === 'merged'
        ? { change: address, commit: COMMIT, at, branch: 'main' }
        : { failure: { kind: 'no_merge_commit', message: 'the plugin reported no commit' } },
  };
}

async function site(store: IWorkflowStore, db: IDatabase, name = 'awaits') {
  const { id: codebaseId, key: projectKey } = await project(db, name);
  const forge = new Map<string, State>();
  const asked: string[] = [];
  let clock = Date.now();
  const deps = {
    store,
    openReads: () => async (address: string) => {
      asked.push(address);
      return answerOf(address, forge.get(address) ?? { down: 'not_found' });
    },
  };
  const target = (key: string) => ({ scope: 'item', projectKey, key }) as const;
  return {
    projectKey,
    forge,
    deps,
    target,
    /** Every URL read since the last call. */
    asked: () => asked.splice(0),
    later: (ms = MINUTE) => void (clock += ms),
    pass: () => readAwaitedPullRequests(deps, () => new Date(clock)),
    /** Hold `key` until the pull request merges, as the operation does: read, then set. */
    until: (key: string, address: string) =>
      store.setCondition({
        target: target(key),
        until: {
          kind: 'pull_request_merged',
          pullRequest: address,
          answer: answerOf(address, forge.get(address) ?? { down: 'not_found' }),
        },
        setBy: 'stage',
        reason: null,
      }),
    untilItem: async (key: string, awaited: string) => {
      await store.recordItemTitle({ projectKey, key: awaited, title: awaited });
      return store.setCondition({
        target: target(key),
        until: { kind: 'item_landed', key: awaited },
        setBy: 'stage',
        reason: null,
      });
    },
    change: (key: string, address: string) =>
      store.recordItemChange({ projectKey, key, change: address, number: null, fromRun: null }),
    /** Start a run on the item `key`, and return its id. */
    run: async (key: string) => {
      const run = await store.createWorkflowRun({
        workflow_name: 'build',
        user_message: '',
        codebase_id: codebaseId,
        item_key: key,
      });
      await store.claimPendingWorkflowRun(run.id);
      return run.id;
    },
    item: (key: string) => store.recordItemTitle({ projectKey, key, title: key }),
    part: (from: string, to: string) =>
      store.recordItemLink({ projectKey, fromKey: from, toKey: to, kind: 'part_of', ...byCli }),
    /** What the holds that keep `key` last found; empty when it may start. */
    keeping: async (key: string) =>
      (await store.holdsKeeping({ projectKey, itemKey: key })).map(({ until }) => until?.read.why),
    /** Why attention asks about each wait. */
    asks: async () => (await unmetHoldItems(store)).map(({ why }) => why),
  };
}

/** The log lines `body` writes. */
async function linesOf(body: () => Promise<unknown>): Promise<string[]> {
  const lines: string[] = [];
  const { level } = rootLogger;
  rootLogger.level = 'info';
  const previous = setLogSink(line => lines.push(line));
  try {
    await body();
  } finally {
    setLogSink(previous);
    rootLogger.level = level;
  }
  return lines;
}

export function describeAwaitedPullRequestConformance(makeHarness: () => Promise<Harness>): void {
  const withStore = async (body: (store: IWorkflowStore, db: IDatabase) => Promise<void>) => {
    const harness = await makeHarness();
    try {
      await body(harness.store, harness.db);
    } finally {
      await harness.close();
    }
  };

  test('an item waits for a pull request until a pass sees it merged, through a close and a reopen', async () => {
    await withStore(async (store, db) => {
      const on = await site(store, db);
      on.forge.set(url(1), 'open');
      const { hold } = await on.until('a', url(1));
      expect(hold.until).toMatchObject({
        kind: 'pull_request_merged',
        pullRequest: url(1),
        read: { answer: 'not_yet' },
      });
      expect(await on.until('a', url(1))).toMatchObject({
        hold: { id: hold.id },
        alreadySet: true,
      });

      on.forge.set(url(1), 'closed');
      on.later();
      expect(await on.pass()).toEqual({ merged: false, errors: [] });
      expect(await unmetHoldItems(store)).toMatchObject([
        {
          kind: 'unmet_hold',
          item: { key: 'a' },
          until: { kind: 'pull_request_merged', pullRequest: url(1) },
          why: 'the pull request was closed without merging',
        },
      ]);

      on.forge.set(url(1), 'open');
      on.later();
      await on.pass();
      expect(await on.asks()).toEqual([]);
      expect(await on.keeping('a')).toEqual(['the pull request is open']);

      on.forge.set(url(1), 'merged');
      on.later();
      expect(await on.pass()).toEqual({ merged: true, errors: [] });
      expect(await on.keeping('a')).toEqual([]);
      expect((await store.liftMetHolds()).map(({ id }) => id)).toEqual([hold.id]);
      // Nothing waits for it any more, so its row goes with the next pass.
      await on.pass();
      expect((await db.query('SELECT * FROM remote_agent_pull_request_reads')).rows).toEqual([]);
    });
  });

  test('a pull request that has merged keeps nothing and is not stored', async () => {
    await withStore(async (store, db) => {
      const on = await site(store, db);
      on.forge.set(url(1), 'merged');
      expect(await on.until('a', url(1))).toMatchObject({
        hold: { until: { read: { answer: 'met' } } },
        alreadySet: false,
      });
      expect((await store.listHolds()).holds).toEqual([]);
      expect(await on.keeping('a')).toEqual([]);
    });
  });

  test('a forge that cannot be read keeps the item and says why, asks once that lasts, and recovers', async () => {
    await withStore(async (store, db) => {
      const on = await site(store, db);
      on.forge.set(url(1), { down: 'no_credential' });
      await on.until('a', url(1));
      const shown = 'the pull request could not be read: forge says no';
      expect(await on.keeping('a')).toEqual([shown]);
      // The setter's login failed, which says nothing of the host's: the host reads at once.
      on.later(1000);
      await on.pass();
      expect(on.asked()).toHaveLength(1);
      // Each failure waits longer than the last: one minute, then two.
      on.later();
      await on.pass();
      expect(on.asked()).toHaveLength(1);
      on.later();
      await on.pass();
      expect(on.asked()).toEqual([]);
      expect(await on.asks()).toEqual([]);
      on.later();
      await on.pass();
      expect(on.asked()).toHaveLength(1);
      expect(await on.asks()).toEqual([shown]);
      expect((await store.listHolds()).holds[0]?.until?.read.answer).toBe('not_yet');

      // One the forge calls temporary asks nobody, however long it lasts.
      on.forge.set(url(1), { down: 'unavailable' });
      on.later(15 * MINUTE);
      await on.pass();
      expect(await on.asks()).toEqual([]);

      on.forge.set(url(1), 'merged');
      on.later(15 * MINUTE);
      await on.pass();
      expect(await on.keeping('a')).toEqual([]);
    });
  });

  test('the log says once that reads started to fail, that they need a person, and that they work again', async () => {
    await withStore(async (store, db) => {
      const on = await site(store, db);
      const logged = async (state: State): Promise<unknown[]> => {
        on.forge.set(url(1), state);
        on.later(15 * MINUTE);
        return (await linesOf(on.pass)).map(line => {
          expect(line).not.toContain('forge says no');
          const { msg, level, pullRequest, projectKey, kind } = JSON.parse(line);
          expect({ level, pullRequest, projectKey }).toEqual({
            level: 40,
            pullRequest: url(1),
            projectKey: on.projectKey,
          });
          return [msg, kind];
        });
      };
      const down = { down: 'authorization' };
      on.forge.set(url(1), down);
      // The setter's own failed read is no failure of the host, and setting it again is none either.
      expect(await linesOf(() => on.until('a', url(1)))).toEqual([]);
      expect(await logged(down)).toEqual([['awaited_pull_request.read_failing', 'authorization']]);
      await on.until('b', url(1));
      expect(await logged(down)).toEqual([]);
      on.forge.set(url(1), 'open');
      await on.until('c', url(1));
      expect(await logged(down)).toEqual([
        ['awaited_pull_request.read_needs_person', 'authorization'],
      ]);
      expect(await logged(down)).toEqual([]);
      // Nobody is needed for a while, but the reads still fail.
      expect(await logged({ down: 'unavailable' })).toEqual([]);
      expect(await logged('open')).toEqual([
        ['awaited_pull_request.read_recovered', 'unavailable'],
      ]);
      expect(await logged('open')).toEqual([]);
    });
  });

  test('a recorded change that is no pull request is no failing read to the log', async () => {
    await withStore(async (store, db) => {
      const on = await site(store, db);
      await on.untilItem('a', 'b');
      await on.change('b', url(1));
      on.forge.set(url(1), { down: 'not_a_pull_request' });
      expect(await linesOf(on.pass)).toEqual([]);
      expect(on.asked()).toEqual([url(1)]);
    });
  });

  test('setting a wait keeps what its read found, and brings a host that backs off back within a minute', async () => {
    await withStore(async (store, db) => {
      const on = await site(store, db);
      on.forge.set(url(1), { down: 'authorization' });
      await on.until('a', url(1));
      for (let failed = 0; failed < 5; failed += 1) {
        on.later(15 * MINUTE);
        await on.pass();
      }
      on.asked();
      on.forge.set(url(1), 'closed');
      await on.until('b', url(1));
      // The host's failure stands beside the setter's answer until the host reads again.
      expect(await on.keeping('b')).toEqual([
        'the pull request was closed without merging, and could not be read again: forge says no',
      ]);
      await on.pass();
      expect(on.asked()).toEqual([url(1)]);
      expect(await on.keeping('b')).toEqual(['the pull request was closed without merging']);
    });
  });

  test('a failed read keeps the last answer, and an answer read before the merge does not undo it', async () => {
    await withStore(async (store, db) => {
      const on = await site(store, db);
      on.forge.set(url(1), 'closed');
      await on.until('a', url(1));
      on.forge.set(url(1), { down: 'unavailable' });
      on.later();
      await on.pass();
      expect(await on.asks()).toEqual([
        'the pull request was closed without merging, and could not be read again: forge says no',
      ]);
      const now = new Date();
      await store.recordPullRequestRead(url(1), answerOf(url(1), 'merged'), now);
      await store.recordPullRequestRead(url(1), answerOf(url(1), 'open'), now);
      await store.recordPullRequestRead(url(1), answerOf(url(1), { down: 'not_found' }), now);
      expect(await on.keeping('a')).toEqual([]);
    });
  });

  test('several waits for one pull request cost one read of it, however many passes look', async () => {
    await withStore(async (store, db) => {
      const on = await site(store, db);
      const other = await site(store, db, 'elsewhere');
      for (const { forge } of [on, other]) forge.set(url(1), 'open');
      await on.until('a', url(1));
      await on.until('b', url(1));
      await other.until('c', url(1));
      await on.pass();
      expect(on.asked()).toEqual([]);
      on.later();
      await Promise.all([on.pass(), on.pass()]);
      expect(on.asked()).toEqual([url(1)]);
      await on.pass();
      expect(on.asked()).toEqual([]);
    });
  });

  test('the forge is read outside the admission lock', async () => {
    await withStore(async (store, db) => {
      const on = await site(store, db);
      on.forge.set(url(1), 'open');
      await on.until('a', url(1));
      on.later();
      let locked = 0;
      // It takes the lock itself, so a read made under it would never return.
      const openReads = () => async () => {
        await store.liftMetHolds();
        locked += 1;
        return answerOf(url(1), 'merged');
      };
      const later = () => new Date(Date.now() + 2 * MINUTE);
      expect(await readAwaitedPullRequests({ store, openReads }, later)).toMatchObject({
        merged: true,
      });
      expect(locked).toBe(1);
    });
  });

  test('one read that throws is an error of the pass and keeps no other from being read', async () => {
    await withStore(async (store, db) => {
      const on = await site(store, db);
      for (const number of [1, 2]) on.forge.set(url(number), 'open');
      await on.until('a', url(1));
      await on.until('b', url(2));
      const openReads = () => async (address: string) => {
        if (address === url(1)) throw new Error('broken');
        return answerOf(address, 'merged');
      };
      const later = () => new Date(Date.now() + 2 * MINUTE);
      const pass = await readAwaitedPullRequests({ store, openReads }, later);
      expect({ merged: pass.merged, errors: pass.errors.map(String) }).toEqual({
        merged: true,
        errors: ['Error: broken'],
      });
      expect(await on.keeping('b')).toEqual([]);
    });
  });

  test('an awaited item, or a part of it, lands once its recorded pull request is merged by hand', async () => {
    await withStore(async (store, db) => {
      const on = await site(store, db);
      await on.untilItem('a', 'b');
      await on.untilItem('c', 'order');
      await on.part('part', 'order');
      await on.change('b', url(1));
      await on.change('part', url(2));
      on.forge.set(url(1), 'open');
      on.forge.set(url(2), 'merged without its commit');
      expect(await on.pass()).toMatchObject({ merged: true });
      expect(await on.keeping('a')).toEqual(['b is open']);
      // A merge that cannot be recorded says what is missing, and is read again.
      expect(await on.keeping('c')).toEqual([
        `order is open: its part part is open; the change of part, ${url(2)}, could not be read: the plugin reported no commit`,
      ]);

      on.forge.set(url(1), 'merged');
      on.forge.set(url(2), 'merged');
      on.later();
      expect(await on.pass()).toEqual({ merged: true, errors: [] });
      expect(await on.keeping('a')).toEqual([]);
      expect(await on.keeping('c')).toEqual([]);
      const b = await store.recordItemTitle({ projectKey: on.projectKey, key: 'b', title: 'b' });
      expect(await store.getItemMerge(b.id)).toMatchObject({
        change: url(1),
        commit: COMMIT,
        via: 'engine',
      });
      expect(await store.getItemLanding(b.id)).toMatchObject({ branch: 'main' });
    });
  });

  test('a merge by hand after the last run was cancelled or failed is recorded by a pass, and ends what waits for it', async () => {
    await withStore(async (store, db) => {
      const on = await site(store, db);
      const stopped = async () =>
        (await stoppedItems(store)).map(stop => ('item' in stop ? stop.item?.key : stop));
      await on.change('cancelled', url(1));
      await on.change('failed', url(2));
      const [cancelled, failed] = [await on.run('cancelled'), await on.run('failed')];
      for (const number of [1, 2]) on.forge.set(url(number), 'open');
      await on.pass();
      expect(on.asked()).toEqual([]);

      await store.cancelWorkflowRun(cancelled);
      await store.failWorkflowRun(failed, 'broken');
      await on.pass();
      expect(on.asked().sort()).toEqual([url(1), url(2)]);
      expect(await stopped()).toContain('cancelled');

      // Once a hold waits for the item, its pull request is read at the hold's pace.
      await on.untilItem('held', 'cancelled');
      for (const number of [1, 2]) on.forge.set(url(number), 'merged');
      on.later();
      expect(await on.pass()).toEqual({ merged: true, errors: [] });
      expect(on.asked()).toEqual([url(1)]);
      expect(await on.keeping('held')).toEqual([]);
      on.later(HOUR);
      await on.pass();
      for (const [key, number] of [
        ['cancelled', 1],
        ['failed', 2],
      ] as const) {
        const { id } = await on.item(key);
        expect(await store.getItemMerge(id)).toMatchObject({
          change: url(number),
          commit: COMMIT,
          at: '2026-01-01T00:00:00.000Z',
        });
        expect(await store.getItemLanding(id)).toMatchObject({ branch: 'main' });
      }
      expect(await stopped()).toEqual([]);
    });
  });

  test('a merge by hand before the last run was cancelled is recorded by the next pass', async () => {
    await withStore(async (store, db) => {
      const on = await site(store, db);
      await on.change('a', url(1));
      const run = await on.run('a');
      on.forge.set(url(1), 'merged');
      await store.cancelWorkflowRun(run);
      await on.pass();
      expect(await store.getItemMerge((await on.item('a')).id)).toMatchObject({ change: url(1) });
    });
  });

  test('items nobody waits for are read two a minute and once an hour each, and an ended one never', async () => {
    await withStore(async (store, db) => {
      const on = await site(store, db);
      const numbers = [1, 2, 3, 4, 5];
      for (const number of numbers) {
        on.forge.set(url(number), 'closed');
        await on.change(`item-${String(number)}`, url(number));
      }
      const ended = await on.item('item-5');
      await store.recordItemEnd({ itemId: ended.id, key: ended.key, reason: 'dropped', ...byCli });
      const read: string[] = [];
      const readNow = async (): Promise<number> => {
        await on.pass();
        const asked = on.asked();
        read.push(...asked);
        return asked.length;
      };
      expect(await readNow()).toBe(2);
      expect(await readNow()).toBe(0);
      on.later();
      expect(await readNow()).toBe(2);
      on.later();
      expect(await readNow()).toBe(0);
      const left = [1, 2, 3, 4].map(url);
      expect(read.splice(0).sort()).toEqual(left);
      for (const number of numbers)
        expect(await store.getItemMerge((await on.item(`item-${String(number)}`)).id)).toBeNull();

      on.later(HOUR);
      expect(await readNow()).toBe(2);
      on.later();
      expect(await readNow()).toBe(2);
      expect(read.sort()).toEqual(left);
    });
  });

  test('a wait for an item’s own pull request, or that of an item waiting on it, is refused by name', async () => {
    await withStore(async (store, db) => {
      const on = await site(store, db);
      for (const number of [1, 2, 3, 4]) on.forge.set(url(number), 'open');
      const refusal = async (call: Promise<unknown>) =>
        call.then(
          () => undefined,
          (error: unknown) => (error instanceof HoldRefusedError ? error : Promise.reject(error))
        );
      await on.change('a', url(1));
      await on.change('b', url(2));
      await on.untilItem('b', 'a');
      await on.part('m', 'o');
      await on.change('m', url(3));
      const loops: [string, string, string][] = [
        ['a', url(1), `a waits for pull request ${url(1)}, the change of a`],
        ['a', url(2), `b waits for a, which waits for pull request ${url(2)}, the change of b`],
        ['o', url(3), `m waits, as part of o, for pull request ${url(3)}, the change of m`],
      ];
      for (const [held, address, chain] of loops)
        expect(await refusal(on.until(held, address))).toMatchObject({
          code: 'waits_on_itself',
          message: expect.stringContaining(chain),
        });
      expect((await store.listHolds()).holds).toHaveLength(1);

      // The change is recorded after the condition: attention names the chain, and the merge
      // still ends the wait.
      await on.until('late', url(4));
      expect(await on.asks()).toEqual([]);
      await on.change('late', url(4));
      expect(await on.asks()).toEqual([
        `late waits for pull request ${url(4)}, the change of late`,
      ]);
      on.forge.set(url(4), 'merged');
      on.later();
      await on.pass();
      expect(await on.keeping('late')).toEqual([]);
    });
  });

  test('a read that finds nothing new wakes no attention waiter; a new answer does', async () => {
    await withStore(async (store, db) => {
      const on = await site(store, db);
      on.forge.set(url(1), 'open');
      await on.until('a', url(1));
      const advancedBy = async (state: State) => {
        const read = async () =>
          Number(
            (await db.query<{ value: string | number }>(ATTENTION_SEQUENCE_READ_SQL[db.dialect]))
              .rows[0]?.value
          );
        const before = await read();
        on.forge.set(url(1), state);
        on.later(15 * MINUTE);
        await on.pass();
        return (await read()) > before;
      };
      const down = { down: 'no_credential' };
      expect(await advancedBy('open')).toBe(false);
      expect(await advancedBy('closed')).toBe(true);
      expect(await advancedBy(down)).toBe(true);
      expect(await advancedBy(down)).toBe(false);
      // The third failure in a row is what asks someone.
      expect(await advancedBy(down)).toBe(true);
      expect(await advancedBy(down)).toBe(false);
    });
  });
}
