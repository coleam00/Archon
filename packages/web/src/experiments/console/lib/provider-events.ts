/**
 * A run's provider events (text, thinking, tool calls with output, subtasks, ...), as
 * the engine recorded them, held per node.
 *
 * A node's events are fetched once. After that, live `workflow_provider_event` frames
 * are appended as they arrive; nothing refetches the node. Each record is keyed by
 * `(attemptId, seq)`, and `seq` counts an attempt's events from 0, so a hole in an
 * attempt's sequence is a frame this page missed. A hole is closed with one cursor
 * fetch from the last contiguous event. The engine's store writes are not awaited, so
 * that fetch can run before the missing row is committed; the hole then stays open and
 * the next frame for the node retries it, up to {@link GAP_FETCH_ATTEMPTS} times. A row
 * whose write failed never arrives, so the retries stop there; a reconnect, a finished
 * node or the run view's safety-net poll still catches up.
 */
import { useSyncExternalStore } from 'react';
import type { components } from '@/lib/api.generated';
import { requestJson } from './http';

export type ProviderEventRecord = components['schemas']['ProviderEventRecord'];
export type ProviderEvent = ProviderEventRecord['event'];

/** Where a node's records stop being contiguous: an attempt and its last held `seq`. */
export type ProviderEventCursor = Pick<ProviderEventRecord, 'seq'> & {
  attemptId: NonNullable<ProviderEventRecord['attemptId']>;
};

/** Fetch one node's records, all of them or those after a cursor. */
export type ProviderEventFetcher = (
  runId: string,
  stepName: string,
  after?: ProviderEventCursor
) => Promise<ProviderEventRecord[]>;

function recordKey(record: { attemptId: string | null; seq: number }): string {
  return JSON.stringify([record.attemptId, record.seq]);
}

/**
 * Merge records into a node's ordered list: duplicates dropped, each attempt's events
 * by `seq`, attempts in start order. How an attempt not held yet is placed depends on
 * where the records come from:
 * - `'after'`: live frames, or a fetch after a cursor. Everything they carry follows
 *   what is held, so an unseen attempt is the newest.
 * - `'load'`: a node's full load, in the store's order. Its attempts keep that order,
 *   and held attempts it does not contain (frames not committed yet) follow it.
 *
 * Loaded into nothing, records keep the engine's `orderProviderEventRecords` order,
 * which the console cannot import; both are held to
 * `packages/workflows/src/schemas/provider-event-order.fixture.json`.
 */
export function mergeProviderEventRecords(
  existing: readonly ProviderEventRecord[],
  incoming: readonly ProviderEventRecord[],
  from: 'after' | 'load'
): ProviderEventRecord[] {
  const attemptsOf = (records: readonly ProviderEventRecord[]): (string | null)[] => [
    ...new Set(records.map(record => record.attemptId)),
  ];
  const held = attemptsOf(existing);
  const fetched = attemptsOf(incoming);
  const order = from === 'after' ? [...held, ...fetched] : [...fetched, ...held];
  const attemptRank = new Map<string | null, number>();
  for (const attempt of order) {
    if (!attemptRank.has(attempt)) attemptRank.set(attempt, attemptRank.size);
  }

  const seen = new Set(existing.map(recordKey));
  const merged = [...existing];
  for (const record of incoming) {
    const key = recordKey(record);
    if (seen.has(key)) continue;
    seen.add(key);
    merged.push(record);
  }
  return merged.sort(
    (a, b) =>
      (attemptRank.get(a.attemptId) ?? 0) - (attemptRank.get(b.attemptId) ?? 0) || a.seq - b.seq
  );
}

/**
 * Where to fetch from to close the first hole in a node's records: a cursor, `'all'`
 * when no earlier event can anchor one, or null when every attempt is contiguous from 0.
 * Legacy records (null attempt) are never live, so they never have a hole.
 */
export function findProviderEventGap(
  records: readonly ProviderEventRecord[]
): ProviderEventCursor | 'all' | null {
  let previous: ProviderEventCursor | undefined;
  let attemptId: string | null | undefined;
  let expected = 0;
  for (const record of records) {
    if (record.attemptId === null) continue;
    if (record.attemptId !== attemptId) {
      if (attemptId !== undefined && attemptId !== null) {
        previous = { attemptId, seq: expected - 1 };
      }
      attemptId = record.attemptId;
      expected = 0;
    }
    if (record.seq !== expected) {
      // Missing the attempt's start: the cursor after the previous attempt covers it.
      if (expected === 0) return previous ?? 'all';
      return { attemptId: record.attemptId, seq: expected - 1 };
    }
    expected += 1;
  }
  return null;
}

/** The cursor after everything a node holds, for catching up after a missed stretch. */
function lastCursor(records: readonly ProviderEventRecord[]): ProviderEventCursor | 'all' {
  for (const record of [...records].reverse()) {
    if (record.attemptId !== null) return { attemptId: record.attemptId, seq: record.seq };
  }
  return 'all';
}

/** Frame-triggered fetches spent on one hole before it is left to catch-up. */
export const GAP_FETCH_ATTEMPTS = 3;

interface StepState {
  records: ProviderEventRecord[];
  loaded: boolean;
  fetching: boolean;
  /** A catch-up was asked for while a fetch was in flight; it runs when that ends. */
  catchUpPending: boolean;
  /** Frame-triggered fetches per hole, keyed by the cursor that targets it. */
  gapFetches: Map<string, number>;
}

/** One run's events by node, replaced (never mutated) on every change. */
export type RunProviderEvents = ReadonlyMap<string, readonly ProviderEventRecord[]>;

const EMPTY: RunProviderEvents = new Map();

/** The step recorded agent text, in any of its attempts. */
export function stepHasText(providerEvents: RunProviderEvents, step: string): boolean {
  return (providerEvents.get(step) ?? []).some(r => r.event.type === 'agent_message_chunk');
}

export interface ProviderEventStore {
  /** Fetch a node's events unless it is already loaded or loading. */
  load(runId: string, stepName: string): void;
  /** Append one live frame. A frame for a node not yet loaded waits for its load. */
  receive(record: ProviderEventRecord): void;
  /** Fetch whatever every loaded node may have missed, e.g. after a reconnect. */
  catchUp(runId: string): void;
  /**
   * A node finished: fetch what it may have missed at its end. `nodeId` is the live
   * frame's bare node id, which names a node inside a loop group or fan-out only by
   * its prefixed step name, so every other loaded node with an open hole is caught up
   * too; their tails are left to `catchUp`.
   */
  nodeFinished(runId: string, nodeId: string): void;
  snapshot(runId: string): RunProviderEvents;
  subscribe(listener: () => void): () => void;
}

export function createProviderEventStore(fetcher: ProviderEventFetcher): ProviderEventStore {
  const runs = new Map<string, Map<string, StepState>>();
  const snapshots = new Map<string, RunProviderEvents>();
  const listeners = new Set<() => void>();

  const stepState = (runId: string, stepName: string): StepState => {
    let steps = runs.get(runId);
    if (steps === undefined) {
      steps = new Map();
      runs.set(runId, steps);
    }
    let state = steps.get(stepName);
    if (state === undefined) {
      state = {
        records: [],
        loaded: false,
        fetching: false,
        catchUpPending: false,
        gapFetches: new Map(),
      };
      steps.set(stepName, state);
    }
    return state;
  };

  const publish = (runId: string): void => {
    const steps = runs.get(runId);
    snapshots.set(
      runId,
      new Map([...(steps ?? new Map<string, StepState>())].map(([step, s]) => [step, s.records]))
    );
    for (const listener of listeners) listener();
  };

  const fetchInto = (
    runId: string,
    stepName: string,
    from: ProviderEventCursor | 'all',
    onDone?: () => void
  ): void => {
    const state = stepState(runId, stepName);
    if (state.fetching) return;
    state.fetching = true;
    fetcher(runId, stepName, from === 'all' ? undefined : from)
      .then(records => {
        state.records = mergeProviderEventRecords(
          state.records,
          records,
          from === 'all' ? 'load' : 'after'
        );
        state.loaded = true;
        publish(runId);
      })
      .catch((err: unknown) => {
        // The next frame or reconnect retries; the node keeps what it already shows.
        console.warn('[console] provider events fetch failed', { runId, stepName, err });
      })
      .finally(() => {
        state.fetching = false;
        onDone?.();
        if (state.catchUpPending) {
          state.catchUpPending = false;
          catchUpStep(runId, stepName);
        }
      });
  };

  /**
   * Fetch from a loaded node's first hole, or after its last event. A fetch in flight
   * may stop short of what this one asks for, so the request waits for it instead of
   * being dropped.
   */
  const catchUpStep = (runId: string, stepName: string): void => {
    const state = stepState(runId, stepName);
    if (!state.loaded) return;
    if (state.fetching) {
      state.catchUpPending = true;
      return;
    }
    fetchInto(runId, stepName, findProviderEventGap(state.records) ?? lastCursor(state.records));
  };

  const closeGap = (runId: string, stepName: string): void => {
    const state = stepState(runId, stepName);
    if (!state.loaded || state.fetching) return;
    const gap = findProviderEventGap(state.records);
    if (gap === null) return;
    const key = JSON.stringify(gap);
    const spent = state.gapFetches.get(key) ?? 0;
    if (spent >= GAP_FETCH_ATTEMPTS) return;
    state.gapFetches.set(key, spent + 1);
    fetchInto(runId, stepName, gap);
  };

  return {
    load(runId, stepName): void {
      const state = stepState(runId, stepName);
      if (state.loaded || state.fetching) return;
      // Frames that arrived while loading may sit past rows the load did not see yet.
      fetchInto(runId, stepName, 'all', () => {
        closeGap(runId, stepName);
      });
    },
    receive(record): void {
      const state = stepState(record.runId, record.stepName);
      const merged = mergeProviderEventRecords(state.records, [record], 'after');
      if (merged.length === state.records.length) return; // duplicate
      state.records = merged;
      publish(record.runId);
      closeGap(record.runId, record.stepName);
    },
    catchUp(runId): void {
      for (const step of runs.get(runId)?.keys() ?? []) catchUpStep(runId, step);
    },
    nodeFinished(runId, nodeId): void {
      for (const [step, state] of runs.get(runId) ?? []) {
        if (step === nodeId || findProviderEventGap(state.records) !== null) {
          catchUpStep(runId, step);
        }
      }
    },
    snapshot(runId): RunProviderEvents {
      return snapshots.get(runId) ?? EMPTY;
    },
    subscribe(listener): () => void {
      listeners.add(listener);
      return (): void => {
        listeners.delete(listener);
      };
    },
  };
}

async function fetchProviderEvents(
  runId: string,
  stepName: string,
  after?: ProviderEventCursor
): Promise<ProviderEventRecord[]> {
  const res = await requestJson('/api/workflows/runs/{runId}/provider-events', 'get', {
    params: { runId },
    query: { step: stepName, attemptId: after?.attemptId, afterSeq: after?.seq },
  });
  return res.events;
}

/** The console's one store; the SSE wiring feeds it and run views read it. */
export const providerEventStore = createProviderEventStore(fetchProviderEvents);

/** A run's provider events by node, re-rendering on every change. */
export function useRunProviderEvents(runId: string | null): RunProviderEvents {
  return useSyncExternalStore(
    listener => providerEventStore.subscribe(listener),
    () => (runId === null ? EMPTY : providerEventStore.snapshot(runId)),
    () => EMPTY
  );
}
