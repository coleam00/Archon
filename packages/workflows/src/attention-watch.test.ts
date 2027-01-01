// @archon-test-isolated
import { describe, expect, mock, setSystemTime, spyOn, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { getArchonWorkspacesPath } from '@archon/paths/archon-paths';
import * as paths from '@archon/paths';
import { trackTempRoots } from '@archon/paths/test-utils';
import { attentionWatchReader } from './attention-needs';
import {
  listAttentionQueue,
  readAttentionQueueItem,
  readAttentionQueueItemByRef,
  type AttentionQueueItemWithoutRun,
  heldRunOf,
} from './attention-queue';
import { emitWorkflowNotice } from './workflow-notice';
import { waitedOnElsewhere } from './owner-observation';
import { blockOnChildren, pauseAtAttention, stalledCall } from './store-conformance/fixtures';
import type { AttentionScope } from './attention-scope';
import {
  attentionStreamLineSchema,
  watchAttentionQueue,
  type AttentionStreamLine,
  type AttentionWatchHost,
} from './attention-watch';
import { terminalFacts } from './attention-watch-events';
import type { AttentionWatchOptions } from './engine-port';
import { createFileWorkflowStore } from './file-store';
import { splitAttentionRead, type AttentionRead } from './schemas/attention-degraded';
import type { WorkflowWaitContext } from './schemas/workflow-run';
import {
  executionClaim,
  WorkflowEventCursorError,
  workflowEventCursor,
  type IWorkflowStore,
} from './store';

const roots = trackTempRoots();
const host: AttentionWatchHost = { branchOf: async () => null };

async function makeStore(): Promise<IWorkflowStore> {
  return createFileWorkflowStore({
    root: roots(await mkdtemp(join(tmpdir(), 'archon-attention-watch-'))),
  });
}

async function running(
  store: IWorkflowStore,
  project = 'alpha',
  codebaseId?: string
): Promise<string> {
  const run = await store.createWorkflowRun({
    workflow_name: 'wf',
    user_message: '',
    codebase_id: codebaseId,
  });
  await store.claimPendingWorkflowRun(run.id);
  await store.updateWorkflowRun(run.id, {
    output_root: join(getArchonWorkspacesPath(), '_cwd', project),
  });
  return run.id;
}

function ask(
  labels: Record<string, string> = {}
): Extract<WorkflowWaitContext, { kind: 'attention' }> & { pauseId: string } {
  return {
    owner: 'node',
    nodeId: 'ask',
    kind: 'attention',
    waitingSince: new Date().toISOString(),
    message: 'Which base?',
    pauseId: randomUUID(),
    form: 'select',
    options: [{ id: 'main' }, { id: 'dev' }],
    labels,
  };
}

async function pausedAtAsk(
  store: IWorkflowStore,
  labels: Record<string, string> = {},
  project?: string
): Promise<{ runId: string; wait: ReturnType<typeof ask> }> {
  const runId = await running(store, project);
  const wait = ask(labels);
  await store.pauseWorkflowRunForWait(runId, wait, { kind: 'started', stepName: 'ask' });
  return { runId, wait };
}

/** An approval wait at `review`, each with its own occurrence. */
const review = (): Extract<WorkflowWaitContext, { kind: 'attention' }> & { pauseId: string } => ({
  owner: 'node',
  nodeId: 'review',
  kind: 'attention',
  waitingSince: new Date().toISOString(),
  message: 'Ship it?',
  form: 'approval',
  pauseId: randomUUID(),
});

const answer = (pauseId: string) => ({
  pauseId,
  answer: { decision: 'main', text: '' },
  answeredVia: 'cli',
  answeredAt: '2026-10-15T00:00:00.000Z',
});

/** Starts a watch whose every line is checked against the published schema. */
async function watch(
  store: IWorkflowStore,
  options: Partial<AttentionWatchOptions> & {
    bookmarkIntervalMs?: number;
    readCheckIntervalMs?: number;
  } = {},
  watchHost: AttentionWatchHost = host
): Promise<{
  lines: AttentionStreamLine[];
  close: () => Promise<void>;
  next: (match: (line: AttentionStreamLine) => boolean) => Promise<AttentionStreamLine>;
}> {
  const lines: AttentionStreamLine[] = [];
  const handle = await watchAttentionQueue(
    store,
    watchHost,
    line => {
      lines.push(attentionStreamLineSchema.parse(line));
    },
    { scope: { kind: 'all' }, pollIntervalMs: 5, ...options }
  );
  const next = async (
    match: (line: AttentionStreamLine) => boolean
  ): Promise<AttentionStreamLine> => {
    for (let waited = 0; waited < 5000; waited += 5) {
      const found = lines.find(match);
      if (found) return found;
      await Bun.sleep(5);
    }
    throw new Error(`no matching line in ${JSON.stringify(lines)}`);
  };
  return { lines, close: () => handle.close(), next };
}

const ofRun =
  (runId: string, type: AttentionStreamLine['type']) =>
  (line: AttentionStreamLine): boolean =>
    line.type === type && 'runId' in line && line.runId === runId;
const attentionOf =
  (runId: string, revision?: number) =>
  (line: AttentionStreamLine): boolean =>
    line.type === 'attention' &&
    heldRunOf(line.item)?.id === runId &&
    (revision === undefined || line.item.revision === revision);

describe('watchAttentionQueue', () => {
  test.each(['attention', 'resolved', 'unmatched', 'terminal', 'resumed'] as const)(
    'a rejected %s line retries before later cursors are delivered',
    async type => {
      const store = await makeStore();
      const runId = await running(store);
      const wait = ask({ ci: 'pr' });
      if (type === 'resolved' || type === 'unmatched')
        await store.pauseWorkflowRunForWait(runId, wait, { kind: 'started', stepName: 'ask' });
      if (type === 'resumed') await store.failWorkflowRun(runId, 'failed');
      const start = await store.getWorkflowEventHead();
      const accepted: AttentionStreamLine[] = [];
      const rejected: AttentionStreamLine[] = [];
      let accepting = false;
      const stream = await watchAttentionQueue(
        store,
        host,
        async line => {
          if (line.type === type && !(line.type === 'attention' && line.snapshot) && !accepting) {
            rejected.push(line);
            throw new Error('consumer unavailable');
          }
          accepted.push(line);
        },
        { scope: { kind: 'all' }, labels: { ci: 'pr' }, pollIntervalMs: 5, bookmarkIntervalMs: 0 }
      );
      const until = async (condition: () => boolean): Promise<void> => {
        const deadline = performance.now() + 15_000;
        while (performance.now() < deadline) {
          if (condition()) return;
          await Bun.sleep(5);
        }
        throw new Error(`delivery did not retry: ${JSON.stringify({ rejected, accepted })}`);
      };
      try {
        if (type === 'attention')
          await store.pauseWorkflowRunForWait(runId, wait, { kind: 'started', stepName: 'ask' });
        if (type === 'resolved' || type === 'resumed') await store.resumeWorkflowRun(runId);
        if (type === 'unmatched')
          await store.labelAttentionWait(runId, {
            pauseId: wait.pauseId,
            set: { ci: 'other' },
            unset: [],
            via: 'cli',
          });
        if (type === 'terminal') await store.failWorkflowRun(runId, 'failed');
        const head = await store.getWorkflowEventHead();
        await until(() => rejected.length >= 3);
        expect(rejected.every(line => isDeepStrictEqual(line, rejected[0]))).toBe(true);
        expect(accepted.some(line => 'cursor' in line && line.cursor === head)).toBe(false);
        accepting = true;
        await until(() => accepted.some(line => line.type === 'bookmark' && line.cursor === head));
        expect(accepted).toContainEqual(rejected[0]);
        expect(
          accepted.filter(line => line.type === type && 'cursor' in line && line.cursor !== start)
        ).toHaveLength(1);
      } finally {
        await stream.close();
      }
    },
    40_000
  );

  test('a rejected degradation warning retains the cursor until the consumer accepts it', async () => {
    const store = await makeStore();
    const a = await running(store);
    const b = await running(store);
    const start = await store.getWorkflowEventHead();
    const feed: IWorkflowStore = Object.create(store);
    let broken = false;
    feed.getWorkflowRun = id =>
      broken && id === a ? Promise.reject(new Error('unreadable')) : store.getWorkflowRun(id);
    const reads: string[] = [];
    feed.readWorkflowEventsAfter = (cursor, options) => {
      reads.push(cursor);
      return store.readWorkflowEventsAfter(cursor, options);
    };
    const lines: AttentionStreamLine[] = [];
    let attempts = 0;
    let accepting = false;
    const stream = await watchAttentionQueue(
      feed,
      host,
      async line => {
        if (line.type === 'degraded') {
          attempts++;
          if (!accepting) throw new Error('consumer unavailable');
        }
        lines.push(attentionStreamLineSchema.parse(line));
      },
      { scope: { kind: 'all' }, pollIntervalMs: 5 }
    );
    const until = async (condition: () => boolean): Promise<void> => {
      for (let waited = 0; waited < 1000; waited += 5) {
        if (condition()) return;
        await Bun.sleep(5);
      }
      throw new Error('consumer did not reach the expected delivery');
    };
    try {
      broken = true;
      await store.failWorkflowRun(a, 'failed');
      await store.failWorkflowRun(b, 'failed');
      await store.resumeWorkflowRun(b);
      await until(() => attempts >= 3);
      expect(lines.map(line => line.type)).toEqual(['ready']);
      expect(reads.every(cursor => cursor === start)).toBe(true);
      accepting = true;
      await until(() => lines.some(ofRun(b, 'resumed')));
      expect(lines.map(line => line.type)).toEqual(['ready', 'degraded', 'terminal', 'resumed']);
      expect(lines[1]).toEqual({ type: 'degraded', reason: 'run_unreadable', cursor: start });
    } finally {
      await stream.close();
    }
  });

  test.each(['all', 'project'] as const)(
    'an unreadable run cannot block independent lifecycle lines (%s)',
    async kind => {
      const store = await makeStore();
      const a = await running(store, 'secret');
      const b = await running(store);
      const failing: IWorkflowStore = Object.create(store);
      let broken = false;
      failing.getWorkflowRun = id =>
        broken && id === a
          ? Promise.reject(new Error('private read failure'))
          : store.getWorkflowRun(id);
      const logger = paths.createLogger('test');
      const warnings: unknown[] = [];
      const warn = spyOn(logger, 'warn').mockImplementation(
        (...args: Parameters<typeof logger.warn>) => {
          warnings.push(args);
        }
      );
      const error = spyOn(logger, 'error').mockImplementation(() => {});
      const log = spyOn(paths, 'createLogger').mockReturnValue(logger);
      const stream = await watch(failing, {
        scope:
          kind === 'all'
            ? { kind }
            : {
                kind,
                project: { key: '_cwd/alpha', codebaseId: null, name: 'alpha' },
              },
      });
      const start = await store.getWorkflowEventHead();
      try {
        broken = true;
        await store.failWorkflowRun(a, 'failed');
        await store.failWorkflowRun(b, 'failed');
        await store.resumeWorkflowRun(b);
        const terminal = await stream.next(ofRun(b, 'terminal'));
        const resumed = await stream.next(ofRun(b, 'resumed'));
        const degraded = await stream.next(line => line.type === 'degraded');
        expect(degraded).toEqual({ type: 'degraded', reason: 'run_unreadable', cursor: start });
        expect(JSON.stringify(stream.lines)).not.toContain(a);
        expect(JSON.stringify(stream.lines)).not.toContain('private read failure');
        expect(JSON.stringify(warnings)).toContain(a);
        expect(stream.lines.indexOf(terminal)).toBeLessThan(stream.lines.indexOf(resumed));
        broken = false;
        const replay = await watch(store, { after: start });
        try {
          await replay.next(ofRun(b, 'resumed'));
          expect(replay.lines.filter(ofRun(a, 'terminal'))).toHaveLength(1);
          expect(replay.lines.filter(ofRun(b, 'terminal'))).toEqual([terminal]);
          expect(replay.lines.filter(ofRun(b, 'resumed'))).toEqual([resumed]);
        } finally {
          await replay.close();
        }
        if (terminal.type !== 'terminal') throw new Error('expected terminal');
        const after = await watch(store, { after: terminal.cursor });
        try {
          expect(await after.next(ofRun(b, 'resumed'))).toEqual(resumed);
          expect(after.lines.filter(ofRun(b, 'terminal'))).toEqual([]);
        } finally {
          await after.close();
        }
      } finally {
        await stream.close();
        log.mockRestore();
        warn.mockRestore();
        error.mockRestore();
      }
    }
  );

  test.each(['run', 'codebase', 'branch'] as const)(
    'projection faults retry once and isolate repeated failures at the %s boundary',
    async boundary => {
      for (const persistent of [false, true]) {
        const store = await makeStore();
        const a = await running(store, 'alpha', boundary === 'codebase' ? 'cb-a' : undefined);
        const b = await running(store);
        const failing: IWorkflowStore = Object.create(store);
        let active = false;
        let failures = 0;
        let held = true;
        failing.readWorkflowEventsAfter = (cursor, opts) =>
          held
            ? Promise.resolve({ events: [], next: cursor })
            : store.readWorkflowEventsAfter(cursor, opts);
        const fault = (): void => {
          if (active && (persistent || failures === 0)) {
            failures++;
            throw new Error('projection unavailable');
          }
        };
        failing.getWorkflowRun = async id => {
          if (boundary === 'run' && id === a) fault();
          return store.getWorkflowRun(id);
        };
        failing.getProjectIdentity = async id => {
          if (boundary === 'codebase') fault();
          return {
            id,
            name: 'alpha',
            repository_url: null,
            default_cwd: '/alpha',
            storage_key: null,
            kind: 'repo',
          };
        };
        const stream = await watch(
          failing,
          {},
          {
            branchOf: async run => {
              if (boundary === 'branch' && run.id === a) fault();
              return null;
            },
          }
        );
        try {
          active = true;
          await store.pauseWorkflowRunForWait(a, ask(), { kind: 'started', stepName: 'ask' });
          await store.failWorkflowRun(b, 'failed');
          await store.resumeWorkflowRun(b);
          held = false;
          await stream.next(ofRun(b, 'resumed'));
          if (persistent) {
            expect(stream.lines.some(line => line.type === 'degraded')).toBe(true);
            expect(stream.lines.filter(attentionOf(a))).toEqual([]);
          } else {
            expect(stream.lines.filter(attentionOf(a))).toHaveLength(1);
            expect(stream.lines.some(line => line.type === 'degraded')).toBe(false);
          }
          expect(failures).toBe(persistent ? 3 : 1);
        } finally {
          await stream.close();
        }
      }
    }
  );

  test('lookahead crosses follower pages and isolates repeated deliveries within each page', async () => {
    const store = await makeStore();
    const a = await running(store);
    const b = await running(store);
    const start = await store.getWorkflowEventHead();
    await store.failWorkflowRun(a, 'failed');
    await store.failWorkflowRun(b, 'failed');
    await store.resumeWorkflowRun(b);
    const original = await store.readWorkflowEventsAfter(start, { limit: 100 });
    const events = [
      ...Array.from({ length: 501 }, () => original.events[0]),
      ...original.events.slice(1),
    ].map((delivery, index) => ({
      ...delivery,
      cursor: workflowEventCursor(`fixture:${index + 1}`),
    }));
    const first = workflowEventCursor('fixture:0');
    const feed: IWorkflowStore = Object.create(store);
    feed.getWorkflowEventHead = async () => first;
    feed.readWorkflowEventsAfter = async (cursor, { limit }) => {
      const offset = cursor === first ? 0 : events.findIndex(event => event.cursor === cursor) + 1;
      const page = events.slice(offset, offset + limit);
      return { events: page, next: page.at(-1)?.cursor ?? cursor };
    };
    let failures = 0;
    feed.getWorkflowRun = async id => {
      if (id === a) {
        failures++;
        throw new Error('unreadable');
      }
      return store.getWorkflowRun(id);
    };
    const stream = await watch(feed);
    try {
      expect(await stream.next(ofRun(b, 'terminal'))).toHaveProperty('cursor', events[501].cursor);
      expect(await stream.next(ofRun(b, 'resumed'))).toHaveProperty('cursor', events[502].cursor);
      expect(failures).toBe(6);
      expect(stream.lines.filter(line => line.type === 'degraded')).toHaveLength(2);
    } finally {
      await stream.close();
    }
  });

  test('outage scans probe each run once across pages and retry on recovery', async () => {
    const store = await makeStore();
    const a = await running(store);
    const b = await running(store);
    const c = await running(store);
    const start = await store.getWorkflowEventHead();
    for (const id of [a, b, c]) await store.failWorkflowRun(id, 'failed');
    await store.resumeWorkflowRun(b);
    const original = await store.readWorkflowEventsAfter(start, { limit: 100 });
    const events = [
      original.events[0],
      ...Array.from({ length: 201 }, () => original.events[1]),
      ...original.events.slice(2),
    ].map((delivery, index) => ({
      ...delivery,
      cursor: workflowEventCursor(`fixture:${index + 1}`),
    }));
    const first = workflowEventCursor('fixture:0');
    let down = true;
    let probes = new Map<string, number>();
    const scans: Map<string, number>[] = [];
    const feed: IWorkflowStore = Object.create(store);
    feed.getWorkflowEventHead = async () => first;
    feed.readWorkflowEventsAfter = async (cursor, { limit }) => {
      const offset = cursor === first ? 0 : events.findIndex(event => event.cursor === cursor) + 1;
      const page = events.slice(offset, offset + limit);
      if (down && limit === 100 && page.length === 0) {
        scans.push(probes);
        probes = new Map();
      }
      return { events: page, next: page.at(-1)?.cursor ?? cursor };
    };
    feed.getWorkflowRun = async id => {
      if (down) {
        probes.set(id, (probes.get(id) ?? 0) + 1);
        throw new Error('store outage');
      }
      return store.getWorkflowRun(id);
    };
    const stream = await watch(feed, { bookmarkIntervalMs: 0 });
    try {
      await stream.next(line => line.type === 'degraded' && scans.length >= 2);
      expect(scans.slice(0, 2).map(scan => [scan.get(a), scan.get(b), scan.get(c)])).toEqual([
        [2, 1, 1],
        [1, 1, 1],
      ]);
      expect(stream.lines.some(line => line.type === 'terminal')).toBe(false);
      expect(stream.lines.some(line => line.type === 'bookmark')).toBe(false);
      down = false;
      await stream.next(ofRun(b, 'resumed'));
      expect(
        stream.lines
          .filter(line => line.type === 'terminal' || line.type === 'resumed')
          .map(line => line.cursor)
      ).toEqual(events.map(event => event.cursor));
    } finally {
      await stream.close();
    }
  });

  test.each(['latched', 'during witness'] as const)(
    'an outage retries without skipping, including a cached earlier success (%s)',
    async recovery => {
      const store = await makeStore();
      const a = await running(store);
      const b = await running(store);
      const c = await running(store);
      const start = await store.getWorkflowEventHead();
      let held = true;
      let down = false;
      let attempts = 0;
      const feed: IWorkflowStore = Object.create(store);
      feed.readWorkflowEventsAfter = (cursor, opts) =>
        held
          ? Promise.resolve({ events: [], next: cursor })
          : store.readWorkflowEventsAfter(cursor, opts);
      feed.getWorkflowRun = async id => {
        if (id === b && attempts === 0) down = true;
        if (down) {
          attempts++;
          if (recovery === 'during witness' && id === c) down = false;
          else throw new Error('store outage');
        }
        return store.getWorkflowRun(id);
      };
      const stream = await watch(feed, { bookmarkIntervalMs: 0 });
      try {
        await store.failWorkflowRun(a, 'failed');
        const safe = (await store.readWorkflowEventsAfter(start, { limit: 1 })).events[0].cursor;
        await store.failWorkflowRun(b, 'failed');
        await store.resumeWorkflowRun(a);
        await store.failWorkflowRun(c, 'failed');
        held = false;
        if (recovery === 'latched') {
          const warning = await stream.next(line => line.type === 'degraded' && attempts >= 8);
          expect(warning).toEqual({ type: 'degraded', reason: 'run_unreadable', cursor: safe });
          expect(stream.lines.filter(line => line.type === 'terminal')).toHaveLength(1);
          expect(stream.lines.filter(line => line.type === 'degraded')).toHaveLength(1);
          expect(stream.lines.some(line => line.type === 'bookmark' && line.cursor !== start)).toBe(
            false
          );
          down = false;
        }
        await stream.next(ofRun(c, 'terminal'));
        expect(
          stream.lines.filter(line => line.type === 'terminal' || line.type === 'resumed')
        ).toMatchObject([
          { type: 'terminal', runId: a },
          { type: 'terminal', runId: b },
          { type: 'resumed', runId: a },
          { type: 'terminal', runId: c },
        ]);
        const expected = await store.readWorkflowEventsAfter(start, { limit: 100 });
        expect(
          stream.lines
            .filter(line => line.type === 'terminal' || line.type === 'resumed')
            .map(line => ('cursor' in line ? line.cursor : null))
        ).toEqual(expected.events.map(event => event.cursor));
      } finally {
        await stream.close();
      }
    }
  );

  test.each(['invalid cursor', 'close'] as const)('lookahead respects %s', async mode => {
    const store = await makeStore();
    const a = await running(store);
    const start = await store.getWorkflowEventHead();
    let entered!: () => void;
    const probing = new Promise<void>(resolve => {
      entered = resolve;
    });
    let release!: () => void;
    const pending = new Promise<void>(resolve => {
      release = resolve;
    });
    const feed: IWorkflowStore = Object.create(store);
    let projections = 0;
    feed.getWorkflowRun = async () => {
      projections++;
      throw new Error('unreadable');
    };
    let probes = 0;
    feed.readWorkflowEventsAfter = async (cursor, opts) => {
      if (cursor !== start) {
        probes++;
        entered();
        if (mode === 'invalid cursor') throw new WorkflowEventCursorError();
        await pending;
      }
      return store.readWorkflowEventsAfter(cursor, opts);
    };
    const stream = await watch(feed);
    try {
      await store.failWorkflowRun(a, 'failed');
      await probing;
      if (mode === 'close') {
        await store.createWorkflowEvent({
          workflow_run_id: a,
          event_type: 'workflow_started',
          data: {},
        });
      }
      if (mode === 'invalid cursor') {
        expect(await stream.next(line => line.type === 'error')).toEqual({
          type: 'error',
          error: 'cursor_invalid',
        });
      } else {
        let closed = false;
        const closing = stream.close().then(() => {
          closed = true;
        });
        await Bun.sleep(10);
        expect(closed).toBe(false);
        release();
        await closing;
        expect(stream.lines.map(line => line.type)).toEqual(['ready', 'degraded']);
      }
      expect(probes).toBe(1);
      expect(projections).toBe(2);
    } finally {
      release();
      await stream.close();
    }
  });

  test('isolation leaves a previously emitted open item unresolved', async () => {
    const store = await makeStore();
    const a = await pausedAtAsk(store);
    const b = await running(store);
    let broken = false;
    const stream = await watch(
      store,
      {},
      {
        branchOf: async run => {
          if (broken && run.id === a.runId) throw new Error('branch unavailable');
          return null;
        },
      }
    );
    try {
      broken = true;
      await store.labelAttentionWait(a.runId, {
        pauseId: a.wait.pauseId,
        set: { ci: 'pr' },
        unset: [],
        via: 'cli',
      });
      await store.failWorkflowRun(b, 'failed');
      await stream.next(ofRun(b, 'terminal'));
      expect(stream.lines.filter(attentionOf(a.runId))).toHaveLength(1);
      expect(stream.lines.filter(ofRun(a.runId, 'resolved'))).toEqual([]);
      expect(stream.lines.some(line => line.type === 'degraded')).toBe(true);
    } finally {
      await stream.close();
    }
  });

  test.each(['attention', 'degraded', 'ready'] as const)(
    'startup waits for initial %s delivery and rejects without starting background work',
    async type => {
      const store = await makeStore();
      await pausedAtAsk(store);
      await pausedAtAsk(store);
      await running(store);
      if (type === 'degraded') {
        const rows = await store.listAttentionQueueRows();
        store.listAttentionQueueRows = async () => [
          ...rows,
          { type: 'degraded', reason: 'run_unreadable', runId: 'bad' },
        ];
      }
      const reads = spyOn(store, 'readWorkflowEventsAfter');
      const listRunning = spyOn(store, 'listWorkflowRuns');
      const ownerLoss = mock(() => Promise.resolve(null));
      const doorbell = mock(async () => () => {});
      const entered = Promise.withResolvers<void>();
      const delivery = Promise.withResolvers<void>();
      const cause = new Error('initial delivery rejected');
      const lines: AttentionStreamLine[] = [];
      const startup = watchAttentionQueue(
        store,
        { ...host, ownerLoss, doorbell },
        line => {
          lines.push(line);
          if (line.type === type) {
            entered.resolve();
            return delivery.promise;
          }
          return undefined;
        },
        { scope: { kind: 'all' }, pollIntervalMs: 5 }
      ).then(
        handle => ({ status: 'resolved' as const, handle }),
        error => ({ status: 'rejected' as const, error: error as unknown })
      );
      await entered.promise;
      const pending = await Promise.race([startup, Bun.sleep(10).then(() => 'pending' as const)]);
      delivery.reject(cause);
      const result = await startup;
      if (result.status === 'resolved') await result.handle.close();
      expect(pending).toBe('pending');
      expect(result).toEqual({ status: 'rejected', error: cause });
      expect(lines.map(line => line.type)).toEqual(
        type === 'attention' ? ['attention'] : ['attention', 'attention', type]
      );
      expect(reads).not.toHaveBeenCalled();
      expect(listRunning).not.toHaveBeenCalled();
      expect(ownerLoss).not.toHaveBeenCalled();
      expect(doorbell).not.toHaveBeenCalled();
    }
  );

  test('the snapshot is the open set in scope, as the queue builds it, then ready', async () => {
    const store = await makeStore();
    const other = await pausedAtAsk(store, { ci: 'other' });
    await pausedAtAsk(store, { ci: 'pr' });
    const head = await store.getWorkflowEventHead();

    const filtered = await watch(store, { labels: { ci: 'other' } });
    await filtered.close();
    expect(filtered.lines).toEqual([
      {
        type: 'attention',
        cursor: head,
        snapshot: true,
        project: { key: '_cwd/alpha', codebaseId: null, name: 'alpha' },
        workflow: 'wf',
        parentRunId: null,
        item: (await readAttentionQueueItem({ store, branchOf: host.branchOf }, other.runId))!,
      },
      { type: 'ready', cursor: head },
    ]);

    const beta = await pausedAtAsk(store, {}, 'beta');
    const scoped = await watch(store, {
      scope: { kind: 'project', project: { key: '_cwd/beta', codebaseId: null, name: 'beta' } },
    });
    await scoped.close();
    expect(
      scoped.lines.map(line => (line.type === 'attention' ? heldRunOf(line.item)?.id : line.type))
    ).toEqual([beta.runId, 'ready']);
  });

  test.each([
    ['usage_limit', 'usage_limit'],
    ['usage_limit', 'unreadable'],
    ['unreadable', 'usage_limit'],
  ] as const)('a batched %s to %s transition emits the changed item', async (from, to) => {
    const store = await makeStore();
    const runId = await running(store);
    const pause = async (kind: 'usage_limit' | 'unreadable', hours: number): Promise<void> => {
      if (kind === 'usage_limit') {
        await store.pauseWorkflowRunForWait(
          runId,
          {
            owner: 'node',
            nodeId: 'work',
            kind: 'quota',
            pauseId: randomUUID(),
            waitingSince: new Date().toISOString(),
            resumeAt: new Date(Date.now() + hours * 3_600_000).toISOString(),
          },
          { kind: 'started', stepName: 'work' }
        );
      } else {
        // A wait an older version recorded without a pause identity.
        await store.pauseWorkflowRunForWait(
          runId,
          { ...review(), pauseId: undefined },
          { kind: 'started', stepName: 'review' }
        );
      }
    };
    await pause(from, 1);
    let held = true;
    const holding: IWorkflowStore = Object.create(store);
    holding.readWorkflowEventsAfter = (cursor, options) =>
      held
        ? Promise.resolve({ events: [], next: cursor })
        : store.readWorkflowEventsAfter(cursor, options);
    const stream = await watch(holding, { bookmarkIntervalMs: 0 });
    try {
      await store.resumeWorkflowRun(runId);
      await pause(to, 2);
      const expected = await readAttentionQueueItem({ store, branchOf: host.branchOf }, runId);
      const head = await store.getWorkflowEventHead();
      held = false;
      await stream.next(line => line.type === 'bookmark' && line.cursor === head);
      const items = stream.lines.filter(line => line.type === 'attention');
      expect(items).toHaveLength(2);
      expect(items[1]).toMatchObject({ snapshot: false, item: expected });
      expect(items[0]).toMatchObject({ snapshot: true, item: { kind: from } });
      expect(items[1]).toMatchObject({ item: { kind: to } });
      await store.resumeWorkflowRun(runId);
      expect(await stream.next(ofRun(runId, 'resolved'))).toMatchObject({
        occurrence: null,
        reason: 'withdrawn',
      });
    } finally {
      await stream.close();
    }
  });

  test('a pause, an answer and a completion after the start arrive in order, and no row changes', async () => {
    const store = await makeStore();
    const stream = await watch(store);
    const runId = await running(store);
    const wait = ask();
    await store.pauseWorkflowRunForWait(runId, wait, { kind: 'started', stepName: 'ask' });
    const opened = await stream.next(attentionOf(runId));
    expect(opened).toMatchObject({
      snapshot: false,
      item: { ref: `${runId}:${wait.pauseId}`, run: { id: runId, occurrence: wait.pauseId } },
    });

    await store.answerAttentionWait(runId, answer(wait.pauseId));
    expect(await stream.next(ofRun(runId, 'resolved'))).toMatchObject({
      occurrence: wait.pauseId,
      reason: 'answered',
      answeredVia: 'cli',
      answeredAt: '2026-10-15T00:00:00.000Z',
    });

    await store.resumeWorkflowRun(runId);
    await store.completeWorkflowRun(runId, { duration_ms: 1 });
    expect(await stream.next(ofRun(runId, 'terminal'))).toMatchObject({
      status: 'completed',
      outcome: null,
      project: { key: '_cwd/alpha' },
    });
    const row = await store.getWorkflowRun(runId);
    await stream.close();
    expect(await store.getWorkflowRun(runId)).toEqual(row);
    expect(stream.lines.filter(line => 'runId' in line || line.type === 'attention')).toHaveLength(
      3
    );
  });

  test("a child run's lines name its parent and workflow; a top-level run's name no parent", async () => {
    const store = await makeStore();
    const parentId = await running(store);
    const stream = await watch(store);
    const child = await store.createWorkflowRun({
      workflow_name: 'child-wf',
      user_message: '',
      parent_run_id: parentId,
    });
    await store.claimPendingWorkflowRun(child.id);
    const wait = ask();
    await store.pauseWorkflowRunForWait(child.id, wait, { kind: 'started', stepName: 'ask' });
    const context = { workflow: 'child-wf', parentRunId: parentId };
    expect(await stream.next(attentionOf(child.id))).toMatchObject({
      ...context,
      item: { run: context },
    });

    await store.answerAttentionWait(child.id, answer(wait.pauseId));
    expect(await stream.next(ofRun(child.id, 'resolved'))).toMatchObject(context);
    await store.resumeWorkflowRun(child.id);
    await store.completeWorkflowRun(child.id, { duration_ms: 1 });
    expect(await stream.next(ofRun(child.id, 'terminal'))).toMatchObject({
      ...context,
      cause: null,
    });
    await store.completeWorkflowRun(parentId, { duration_ms: 1 });
    expect(await stream.next(ofRun(parentId, 'terminal'))).toMatchObject({
      workflow: 'wf',
      parentRunId: null,
    });
    await stream.close();
  });

  test('launch failures carry only a fixed indication, including replay after resume', async () => {
    const store = await makeStore();
    const run = await store.createWorkflowRun({ workflow_name: 'launch', user_message: '' });
    const before = await store.getWorkflowEventHead();
    const stream = await watch(store);
    await store.failWorkflowRun(run.id, 'missing remote\nsensitive-marker', {
      pendingOnly: true,
      exitReason: 'launch_failed',
    });
    const terminal = await stream.next(ofRun(run.id, 'terminal'));
    await stream.close();
    expect(terminal).toMatchObject({
      runId: run.id,
      status: 'failed',
      cause: null,
      reason: ['launch failed before the first node'],
    });
    expect(JSON.stringify(stream.lines)).not.toContain('missing remote');
    expect(JSON.stringify(stream.lines)).not.toContain('sensitive-marker');
    await store.resumeWorkflowRun(run.id);
    const replay = await watch(store, { after: before });
    expect(await replay.next(ofRun(run.id, 'terminal'))).toEqual(terminal);
    await replay.close();
  });

  test('a start refused in preflight carries its own message, including replay after resume', async () => {
    const store = await makeStore();
    const run = await store.createWorkflowRun({ workflow_name: 'launch', user_message: '' });
    const before = await store.getWorkflowEventHead();
    const stream = await watch(store);
    await store.failWorkflowRun(run.id, 'not logged in\n\n  log in first', {
      pendingOnly: true,
      exitReason: 'launch_failed',
      preflightRefusal: true,
    });
    const terminal = await stream.next(ofRun(run.id, 'terminal'));
    await stream.close();
    expect(terminal).toMatchObject({ cause: null, reason: ['not logged in', 'log in first'] });
    await store.resumeWorkflowRun(run.id);
    const replay = await watch(store, { after: before });
    expect(await replay.next(ofRun(run.id, 'terminal'))).toEqual(terminal);
    await replay.close();
  });

  test("a failed run's terminal line names the failed node and its recorded class, stable on replay", async () => {
    const store = await makeStore();
    const before = await store.getWorkflowEventHead();
    const runId = await running(store);
    const nodeFailed = (failureKind: string): Promise<void> =>
      store.persistWorkflowEvent({
        workflow_run_id: runId,
        event_type: 'node_failed',
        step_name: 'build',
        data: { error: 'secret text', failure_kind: failureKind },
      });
    await nodeFailed('exec_failed');
    await store.failWorkflowRun(runId, 'node failed');
    const first = await watch(store, { after: before });
    const terminal = await first.next(ofRun(runId, 'terminal'));
    await first.close();
    expect(terminal).toMatchObject({
      status: 'failed',
      workflow: 'wf',
      parentRunId: null,
      cause: { node: 'build', errorClass: 'exec_failed' },
    });
    expect(JSON.stringify(terminal)).not.toContain('secret text');

    // A later attempt's failure is its own line; it does not rewrite the earlier one.
    await store.resumeWorkflowRun(runId);
    await nodeFailed('timeout');
    await store.failWorkflowRun(runId, 'node failed');
    const replay = await watch(store, { after: before });
    await replay.next(line => ofRun(runId, 'terminal')(line) && !isDeepStrictEqual(line, terminal));
    await replay.close();
    const terminals = replay.lines.filter(ofRun(runId, 'terminal'));
    expect(terminals[0]).toEqual(terminal);
    expect(terminals[1]).toMatchObject({ cause: { node: 'build', errorClass: 'timeout' } });
  });

  test('a terminal line has no cause, or no class, when the engine recorded none', async () => {
    const store = await makeStore();
    const stream = await watch(store);
    const unclassified = await running(store);
    await store.persistWorkflowEvent({
      workflow_run_id: unclassified,
      event_type: 'node_failed',
      step_name: 'build',
      data: { error: 'boom' },
    });
    await store.failWorkflowRun(unclassified, 'node failed');
    const outsideNode = await running(store);
    await store.failWorkflowRun(outsideNode, 'setup failed');
    const cancelled = await running(store);
    await store.cancelWorkflowRun(cancelled);

    expect(await stream.next(ofRun(unclassified, 'terminal'))).toMatchObject({
      cause: { node: 'build', errorClass: null },
    });
    expect(await stream.next(ofRun(outsideNode, 'terminal'))).toMatchObject({ cause: null });
    expect(await stream.next(ofRun(cancelled, 'terminal'))).toMatchObject({
      status: 'cancelled',
      cause: null,
    });
    await stream.close();
  });

  test('a terminal line shows the outcome a run completed with, named outcomes included', async () => {
    const store = await makeStore();
    const stream = await watch(store);
    const runId = await running(store);
    await store.completeWorkflowRun(runId, { duration_ms: 1 }, undefined, {
      outcome: { kind: 'enum', value: 'built' },
    });
    expect(await stream.next(ofRun(runId, 'terminal'))).toMatchObject({ outcome: 'built' });
    await stream.close();
  });

  test.each([
    ['a record from before completed_outcome', 'completed', { outcome: 'failed' }, 'failed'],
    [
      'a failed run whose legacy outcome an older binary wrote early',
      'failed',
      { outcome: 'succeeded' },
      null,
    ],
  ] as const)('%s shows the engine display rule', (_, status, fields, expected) => {
    const record = {
      run_id: 'run',
      status,
      error: null,
      first_failed_node: null,
      nodes: [],
      returns: { availability: 'unavailable', node_id: null, reason: 'not_declared' },
      artifacts: { root: null, files: [], limitations: [] },
      ...fields,
    };
    const event = {
      id: 'event',
      workflow_run_id: 'run',
      event_type: `workflow_${status}`,
      step_index: null,
      step_name: null,
      data: { terminal_record: record },
      created_at: '2026-11-16T00:00:00.000Z',
    };
    expect(terminalFacts(event, status).outcome).toBe(expected);
  });

  test('a relabel moves an item between label filters by revision, and unmatched is stateless', async () => {
    const store = await makeStore();
    const other = await watch(store, { labels: { ci: 'other' } });
    const pr = await watch(store, { labels: { ci: 'pr' } });
    const { runId, wait } = await pausedAtAsk(store, { ci: 'other' });
    await other.next(attentionOf(runId, 1));
    const write = { pauseId: wait.pauseId, unset: [], via: 'cli' };

    await store.labelAttentionWait(runId, { ...write, set: { ci: 'other' } });
    await other.next(attentionOf(runId, 2));
    await store.labelAttentionWait(runId, { ...write, set: { ci: 'pr' } });
    expect(await other.next(ofRun(runId, 'unmatched'))).toMatchObject({
      occurrence: wait.pauseId,
      revision: 3,
    });
    await pr.next(attentionOf(runId, 3));

    // Never matched the filter, still told: the stream keeps no memory of what it sent.
    const stranger = await pausedAtAsk(store, { ci: 'x' });
    await store.labelAttentionWait(stranger.runId, {
      pauseId: stranger.wait.pauseId,
      set: { note: 'y' },
      unset: [],
      via: 'cli',
    });
    expect(await other.next(ofRun(stranger.runId, 'unmatched'))).toMatchObject({ revision: 2 });
    await Promise.all([other.close(), pr.close()]);
    expect(other.lines.filter(ofRun(runId, 'resolved'))).toEqual([]);
  });

  test('a project-scoped stream sends nothing for another project', async () => {
    const store = await makeStore();
    const before = await running(store, 'alpha');
    const watched: string[] = [];
    const stream = await watch(
      store,
      {
        scope: { kind: 'project', project: { key: '_cwd/beta', codebaseId: null, name: 'beta' } },
        labels: { ci: 'pr' },
        bookmarkIntervalMs: 0,
      },
      {
        ...host,
        ownerLoss: runId => {
          watched.push(runId);
          return Promise.resolve({ observedStatus: 'running' });
        },
      }
    );
    // With a zero interval every read that reaches the head bookmarks it, so each alpha
    // state below is read by the tail before the next replaces it.
    const caughtUp = async (): Promise<void> => {
      const head = await store.getWorkflowEventHead();
      await stream.next(line => line.type === 'bookmark' && line.cursor === head);
    };
    const runId = await running(store, 'alpha');
    await store.createWorkflowEvent({
      workflow_run_id: runId,
      event_type: 'workflow_started',
      data: {},
    });
    await caughtUp();
    const wait = ask({ ci: 'pr' });
    await store.pauseWorkflowRunForWait(runId, wait, { kind: 'started', stepName: 'ask' });
    await caughtUp();
    await store.labelAttentionWait(runId, {
      pauseId: wait.pauseId,
      set: { ci: 'other' },
      unset: [],
      via: 'cli',
    });
    await caughtUp();
    await store.resumeWorkflowRun(runId);
    await store.failWorkflowRun(runId, 'out-of-scope failure');
    await caughtUp();
    await store.resumeWorkflowRun(runId);
    await store.completeWorkflowRun(runId, { duration_ms: 1 });
    await store.completeWorkflowRun(before, { duration_ms: 1 });
    await caughtUp();
    await stream.close();
    expect(stream.lines.filter(line => line.type !== 'ready' && line.type !== 'bookmark')).toEqual(
      []
    );
    expect(watched).toEqual([]);
  });

  test('restarting after a cursor misses nothing that happened while stopped', async () => {
    const store = await makeStore();
    const open = await pausedAtAsk(store);
    const answered = await pausedAtAsk(store);
    const finishing = await running(store);
    const first = await watch(store);
    const ready = await first.next(line => line.type === 'ready');
    if (ready.type !== 'ready') throw new Error('expected ready');
    await store.completeWorkflowRun(finishing, { duration_ms: 1 });
    const firstTerminal = await first.next(ofRun(finishing, 'terminal'));
    await first.close();

    const late = await pausedAtAsk(store);
    await store.answerAttentionWait(answered.runId, answer(answered.wait.pauseId));
    await store.resumeWorkflowRun(answered.runId);
    await store.completeWorkflowRun(answered.runId, { duration_ms: 1 });

    const second = await watch(store, { after: ready.cursor });
    await second.next(ofRun(answered.runId, 'terminal'));
    await second.close();
    const snapshot = second.lines.filter(line => line.type === 'attention' && line.snapshot);
    const key = (line: AttentionStreamLine): unknown =>
      line.type === 'attention' ? [line.item.ref, line.item.revision] : null;
    expect(snapshot.map(key)).toEqual(
      expect.arrayContaining([
        [`${open.runId}:${open.wait.pauseId}`, 1],
        [`${late.runId}:${late.wait.pauseId}`, 1],
      ])
    );
    expect(snapshot).toHaveLength(2);
    expect(second.lines.filter(ofRun(finishing, 'terminal'))).toEqual([firstTerminal]);
    // The late pause is already held from the snapshot, so its replayed event adds nothing.
    expect(second.lines.filter(attentionOf(late.runId))).toHaveLength(1);
  });

  test.each(['live', 'resume and complete', 'fail and resume'] as const)(
    'a failed run resumes on the cursor feed (%s)',
    async batch => {
      const store = await makeStore();
      let held = batch === 'fail and resume';
      const holding: IWorkflowStore = Object.create(store);
      holding.readWorkflowEventsAfter = (cursor, options) =>
        held
          ? Promise.resolve({ events: [], next: cursor })
          : store.readWorkflowEventsAfter(cursor, options);
      const stream = await watch(holding, { labels: { ci: 'pr' }, bookmarkIntervalMs: 0 });
      const runId = await running(store);
      try {
        await store.failWorkflowRun(runId, 'node failed');
        if (batch !== 'fail and resume') await stream.next(ofRun(runId, 'terminal'));
        held = batch !== 'live';
        await store.resumeWorkflowRun(runId);
        if (batch === 'resume and complete')
          await store.completeWorkflowRun(runId, { duration_ms: 1 });
        const row = await store.getWorkflowRun(runId);
        const head = await store.getWorkflowEventHead();
        held = false;
        await stream.next(line => line.type === 'bookmark' && line.cursor === head);
        const changes = stream.lines.filter(line => 'runId' in line && line.runId === runId);
        expect(changes).toMatchObject([
          { type: 'terminal', status: 'failed' },
          { type: 'resumed', status: 'running', runId, project: { key: '_cwd/alpha' } },
          ...(batch === 'resume and complete' ? [{ type: 'terminal', status: 'completed' }] : []),
        ]);
        const terminal = changes[0];
        if (terminal.type !== 'terminal') throw new Error('expected terminal');
        const resumed = changes[1];
        expect(resumed).toHaveProperty('cursor');
        expect(resumed).not.toHaveProperty('cursor', terminal.cursor);

        const replay = await watch(store, { after: terminal.cursor, bookmarkIntervalMs: 0 });
        try {
          await replay.next(line => line.type === 'bookmark' && line.cursor === head);
          expect(replay.lines.filter(line => 'runId' in line && line.runId === runId)).toEqual(
            changes.slice(1)
          );
        } finally {
          await replay.close();
        }
        expect(await store.getWorkflowRun(runId)).toEqual(row);
      } finally {
        await stream.close();
      }
    }
  );

  test('a cursor the store did not issue rejects before any line', async () => {
    const store = await makeStore();
    const lines: AttentionStreamLine[] = [];
    const rejected = await watchAttentionQueue(store, host, line => void lines.push(line), {
      scope: { kind: 'all' },
      after: workflowEventCursor('sql:1'),
    }).catch((error: unknown) => error);
    expect(rejected).toBeInstanceOf(WorkflowEventCursorError);
    expect(lines).toEqual([]);
  });

  test('a resume without an answer withdraws the item; a re-pause opens it again', async () => {
    const store = await makeStore();
    const stream = await watch(store);
    const runId = await running(store);
    const first = review();
    await store.pauseWorkflowRunForWait(runId, first, { kind: 'started', stepName: 'review' });
    await stream.next(attentionOf(runId));
    await store.resumeWorkflowRun(runId);
    expect(await stream.next(ofRun(runId, 'resolved'))).toMatchObject({
      occurrence: first.pauseId,
      reason: 'withdrawn',
    });
    const second = review();
    await store.pauseWorkflowRunForWait(runId, second, { kind: 'started', stepName: 'review' });
    await stream.next(
      line => line.type === 'attention' && line.item.ref.endsWith(`:${second.pauseId}`)
    );

    // An unanswered select wait that a bare resume reaches again reopens the same occurrence.
    const asked = await pausedAtAsk(store);
    await stream.next(attentionOf(asked.runId));
    await store.resumeWorkflowRun(asked.runId);
    await stream.next(ofRun(asked.runId, 'resolved'));
    await store.pauseWorkflowRunForWait(asked.runId, asked.wait, { kind: 'continued' });
    await stream.next(() => stream.lines.filter(attentionOf(asked.runId)).length === 2);
    await stream.close();
  });

  test('an answer the row no longer records is read from its event in the same page', async () => {
    const store = await makeStore();
    let held = false;
    const holding: IWorkflowStore = Object.create(store);
    holding.readWorkflowEventsAfter = (cursor, options) =>
      held
        ? Promise.resolve({ events: [], next: cursor })
        : store.readWorkflowEventsAfter(cursor, options);
    const asked = await pausedAtAsk(store);
    const stream = await watch(holding);
    await stream.next(line => line.type === 'ready');

    // While the tail is held, each answer is followed by a write that drops it from the row,
    // so only the answer event in the page can tell answered from withdrawn.
    held = true;
    await store.answerAttentionWait(asked.runId, answer(asked.wait.pauseId));
    await store.resumeWorkflowRun(asked.runId);
    await store.pauseWorkflowRunForWait(asked.runId, ask(), { kind: 'started', stepName: 'ask' });
    held = false;

    expect(await stream.next(ofRun(asked.runId, 'resolved'))).toMatchObject({
      occurrence: asked.wait.pauseId,
      reason: 'answered',
      answeredVia: 'cli',
      answeredAt: null,
    });
    await stream.next(() => stream.lines.filter(attentionOf(asked.runId)).length === 2);
    await stream.close();
    expect(
      stream.lines.filter(line => line.type === 'resolved' || line.type === 'attention')
    ).toHaveLength(3);
  });

  test('the answering run reaches the line when the answer event is in a later page', async () => {
    const store = await makeStore();
    let held = false;
    const paging: IWorkflowStore = Object.create(store);
    paging.readWorkflowEventsAfter = (cursor, options) =>
      held
        ? Promise.resolve({ events: [], next: cursor })
        : store.readWorkflowEventsAfter(cursor, { ...options, limit: 1 });
    const asked = await pausedAtAsk(store);
    const stream = await watch(paging);
    await stream.next(line => line.type === 'ready');

    // The label event closes the item from the answered row, a page before the answer event.
    held = true;
    await store.labelAttentionWait(asked.runId, {
      pauseId: asked.wait.pauseId,
      set: { ci: 'pr' },
      unset: [],
      via: 'cli',
    });
    const fromRun = { runId: 'answering-run', nodePath: 'triage.decide' };
    await store.answerAttentionWait(asked.runId, { ...answer(asked.wait.pauseId), fromRun });
    held = false;

    expect(await stream.next(ofRun(asked.runId, 'resolved'))).toMatchObject({
      reason: 'answered',
      answeredAt: '2026-10-15T00:00:00.000Z',
      answeredFromRun: fromRun,
    });
    await stream.close();
  });

  test('a sub-run on another host opens as time passes, outlasts its own events and closes when seen', async () => {
    const store = await makeStore();
    const parentId = await running(store);
    const child = await store.createWorkflowRun({
      workflow_name: 'item',
      user_message: '',
      parent_run_id: parentId,
    });
    await store.claimPendingWorkflowRun(child.id);
    await store.updateWorkflowRun(child.id, {
      metadata: { execution_owner: { host: 'other-host', pid: 7 } },
    });
    await blockOnChildren(store, parentId, [child.id]);
    await store.recordOwnerSeen(child.id);
    let passed = 0;
    const stream = await watch(
      store,
      {},
      {
        ...host,
        ownerElsewhere: {
          runs: () => store.listUnfinishedRuns(),
          elsewhere: (run, now) => waitedOnElsewhere(store, run, now + passed),
        },
      }
    );
    try {
      await stream.next(line => line.type === 'ready');
      await Bun.sleep(30);
      expect(stream.lines.some(line => line.type === 'attention')).toBe(false);

      passed = 10 * 60_000;
      expect(await stream.next(attentionOf(child.id))).toMatchObject({
        snapshot: false,
        parentRunId: parentId,
        item: { kind: 'owner_elsewhere', owner: { host: 'other-host', pid: 7 } },
      });
      // An event of the run says nothing about its process.
      await emitWorkflowNotice(store, {
        runId: child.id,
        node: 'work',
        text: 'still building',
        labels: {},
      });
      await stream.next(ofRun(child.id, 'notice'));
      await Bun.sleep(30);
      expect(stream.lines.filter(attentionOf(child.id))).toHaveLength(1);
      expect(stream.lines.some(ofRun(child.id, 'resolved'))).toBe(false);

      passed = 0;
      expect(await stream.next(ofRun(child.id, 'resolved'))).toMatchObject({ ref: child.id });
    } finally {
      await stream.close();
    }
  });

  test('a stall gives way to its quiet process on another host, and comes back when that is seen', async () => {
    const store = await makeStore();
    const parentId = await running(store);
    const child = await store.createWorkflowRun({
      workflow_name: 'item',
      user_message: '',
      parent_run_id: parentId,
    });
    await store.claimPendingWorkflowRun(child.id);
    await store.updateWorkflowRun(child.id, {
      metadata: { execution_owner: { host: 'other-host', pid: 7 } },
    });
    await blockOnChildren(store, parentId, [child.id]);
    await store.recordOwnerSeen(child.id);
    await store.setToolCallAttention(child.id, 'stream', [stalledCall('stream')]);
    let passed = 0;
    const quietHost: AttentionWatchHost = {
      ...host,
      ownerElsewhere: {
        runs: () => store.listUnfinishedRuns(),
        elsewhere: (run, now) => waitedOnElsewhere(store, run, now + passed),
      },
    };
    /** The kinds a reader of `lines` holds open. */
    const held = (lines: readonly AttentionStreamLine[]): string[] => {
      const open = new Map<string, string>();
      for (const line of lines)
        if (line.type === 'attention') open.set(line.item.ref, line.item.kind);
        else if (line.type === 'resolved') open.delete(line.ref);
      return [...open.values()];
    };
    const stream = await watch(store, {}, quietHost);
    const holds = (kind: string) =>
      stream.next(() => isDeepStrictEqual(held(stream.lines), [kind]));
    try {
      await holds('stalled');
      passed = 10 * 60_000;
      await holds('owner_elsewhere');
      const joined = await watch(store, {}, quietHost);
      await joined.close();
      expect(held(joined.lines)).toEqual(['owner_elsewhere']);
      passed = 0;
      await holds('stalled');
    } finally {
      await stream.close();
    }
  });

  test('terminal and owner_lost reach a label-filtered stream for every run in scope', async () => {
    const store = await makeStore();
    const orphan = await running(store);
    const finishing = await running(store);
    const stream = await watch(
      store,
      { labels: { ci: 'pr' } },
      {
        ...host,
        ownerLoss: (runId, signal) =>
          runId === orphan
            ? Promise.resolve({ observedStatus: 'running' })
            : new Promise(resolve => signal.addEventListener('abort', () => resolve(null))),
      }
    );
    await stream.next(ofRun(orphan, 'owner_lost'));
    await store.completeWorkflowRun(finishing, { duration_ms: 1 });
    expect(await stream.next(ofRun(finishing, 'terminal'))).toMatchObject({ status: 'completed' });
    await stream.close();
  });

  test.each(['completed', 'failed', 'cancelled', 'paused'] as const)(
    '%s disarms owner liveness before awaiting the consumer',
    async status => {
      const store = await makeStore();
      const runId = await running(store);
      const owner = Promise.withResolvers<{ observedStatus: 'running' } | null>();
      const delivered = Promise.withResolvers<void>();
      const accepted = Promise.withResolvers<void>();
      const lines: AttentionStreamLine[] = [];
      let ownerSignal: AbortSignal | undefined;
      const stream = await watchAttentionQueue(
        store,
        {
          ...host,
          ownerLoss: (_runId, signal) => {
            ownerSignal = signal;
            return owner.promise;
          },
        },
        async line => {
          lines.push(line);
          if (line.type === (status === 'paused' ? 'attention' : 'terminal')) {
            delivered.resolve();
            await accepted.promise;
          }
        },
        { scope: { kind: 'all' }, pollIntervalMs: 5 }
      );
      try {
        if (status === 'completed') await store.completeWorkflowRun(runId, { duration_ms: 1 });
        if (status === 'failed') await store.failWorkflowRun(runId, 'failed');
        if (status === 'cancelled') await store.cancelWorkflowRun(runId);
        if (status === 'paused')
          await store.pauseWorkflowRunForWait(runId, ask(), { kind: 'started', stepName: 'ask' });
        await delivered.promise;
        owner.resolve({ observedStatus: 'running' });
        await owner.promise;
        expect(ownerSignal?.aborted).toBe(true);
      } finally {
        owner.resolve(null);
        accepted.resolve();
        await stream.close();
      }
      expect(lines.some(ofRun(runId, 'owner_lost'))).toBe(false);
    }
  );

  test('owner loss arrives once, and only through the liveness port', async () => {
    const store = await makeStore();
    const orphan = await running(store);
    const healthy = await running(store, 'beta');
    const watched: string[] = [];
    // The orphan holds an item; the file store keeps none, so the reads give it one.
    const item = { id: 'item-row', projectKey: '_cwd/alpha', key: 'issue-7' };
    const onItem = <Run extends { id: string }>(run: Run) =>
      run.id === orphan ? { ...run, item_id: item.id } : run;
    const withItem: IWorkflowStore = Object.assign(Object.create(store), {
      listWorkflowRuns: async (options: Parameters<IWorkflowStore['listWorkflowRuns']>[0]) => {
        const page = await store.listWorkflowRuns(options);
        return { ...page, runs: page.runs.map(onItem) };
      },
      getItem: async (id: string) => (id === item.id ? item : null),
    });
    const stream = await watch(
      withItem,
      {},
      {
        ...host,
        ownerLoss: (runId, signal) => {
          watched.push(runId);
          if (runId === orphan) return Promise.resolve({ observedStatus: 'running' });
          return new Promise(resolve => signal.addEventListener('abort', () => resolve(null)));
        },
      }
    );
    const lost = await stream.next(ofRun(orphan, 'owner_lost'));
    expect(lost).toMatchObject({
      observedStatus: 'running',
      project: { key: '_cwd/alpha' },
      item: 'issue-7',
    });
    expect(lost).not.toHaveProperty('stopRequested');
    await Bun.sleep(30);
    await stream.close();
    expect(stream.lines.filter(line => line.type === 'owner_lost')).toHaveLength(1);
    expect(watched.sort()).toEqual([orphan, healthy].sort());

    const portless = await watch(store);
    await store.completeWorkflowRun(healthy, { duration_ms: 1 });
    await portless.next(ofRun(healthy, 'terminal'));
    await portless.close();
    expect(portless.lines.filter(line => line.type === 'owner_lost')).toEqual([]);
  });

  test('the line of a lost run that was asked to stop carries the request and offers no resume', async () => {
    const store = await makeStore();
    const runId = await running(store);
    const stopRequested = { at: '2026-12-07T04:00:00.000Z', by: 'ana' };
    const stream = await watch(
      store,
      {},
      { ...host, ownerLoss: async () => ({ observedStatus: 'running', stopRequested }) }
    );
    expect(await stream.next(ofRun(runId, 'owner_lost'))).toMatchObject({
      stopRequested,
      cause: expect.stringContaining('once its processes are gone'),
      moves: [{ action: 'abandon', via: 'server' }],
    });
    await stream.close();
  });

  /** What the stream said about stalls, in order: each open and each close, by ref. */
  const stallLines = (lines: readonly AttentionStreamLine[]): string[] =>
    lines.flatMap(line =>
      line.type === 'attention' && line.item.kind === 'stalled'
        ? [`open ${line.item.ref}`]
        : line.type === 'resolved'
          ? [`${line.reason} ${line.ref}`]
          : []
    );
  const openedStall = (line: AttentionStreamLine): string => {
    if (line.type !== 'attention' || line.item.kind !== 'stalled') throw new Error('not a stall');
    return line.item.ref;
  };

  test('each stalled stream opens once and closes when it progresses or the run ends, also for a quiet watcher', async () => {
    const store = await makeStore();
    const runId = await running(store);
    const stream = await watch(store);
    const refs: string[] = [];
    try {
      for (const node of ['one', 'two']) {
        await store.setToolCallAttention(runId, node, [stalledCall(node, { nodeId: node })]);
        refs.push(
          openedStall(
            await stream.next(
              line =>
                line.type === 'attention' &&
                line.item.kind === 'stalled' &&
                line.item.run.node === node
            )
          )
        );
      }
      // Another event of the run changes neither stall, so neither is sent again.
      await store.persistWorkflowEvent({
        workflow_run_id: runId,
        event_type: 'node_started',
        step_name: 'other',
      });
      await store.setToolCallAttention(runId, 'one', []);
      await stream.next(line => line.type === 'resolved' && line.ref === refs[0]);
      await store.completeWorkflowRun(runId, { duration_ms: 1 });
      await stream.next(ofRun(runId, 'terminal'));
    } finally {
      await stream.close();
    }
    const [one, two] = refs;
    expect(one).not.toBe(two);
    expect(stallLines(stream.lines)).toEqual([
      `open ${one}`,
      `open ${two}`,
      `withdrawn ${one}`,
      `withdrawn ${two}`,
    ]);
    const quiet = attentionWatchReader('quiet');
    const shown = stream.lines.flatMap(line => quiet(line) ?? []);
    expect(stallLines(shown)).toEqual(stallLines(stream.lines));
    expect(shown.flatMap(line => (line.type === 'attention' ? [line.needs] : []))).toEqual([
      'look',
      'look',
    ]);
  });

  test("a lost owner closes only its own run's stall, while another owner check is still pending", async () => {
    const store = await makeStore();
    const [slow, gone, other] = [await running(store), await running(store), await running(store)];
    for (const runId of [slow, gone])
      await store.setToolCallAttention(runId, 'stream', [stalledCall('stream')]);
    const died = Promise.withResolvers<void>();
    const stream = await watch(
      store,
      {},
      {
        ...host,
        ownerLoss: async (runId, signal) => {
          if (runId === gone) {
            await died.promise;
            return { observedStatus: 'running' };
          }
          // The other owners never answer while the stream is open.
          return new Promise(resolve => signal.addEventListener('abort', () => resolve(null)));
        },
      }
    );
    const ref = openedStall(await stream.next(attentionOf(gone)));
    const notice = async (runId: string, text: string): Promise<void> => {
      await emitWorkflowNotice(store, { runId, node: 'inspect', text, labels: {} });
      await stream.next(line => line.type === 'notice' && line.text === text);
    };
    try {
      died.resolve();
      await stream.next(ofRun(gone, 'owner_lost'));
      await stream.next(line => line.type === 'resolved' && line.ref === ref);
      await notice(other, 'unrelated');
      await notice(gone, 'late');
      await notice(slow, 'still here');
    } finally {
      await stream.close();
    }
    const about = (runId: string) => stallLines(stream.lines).filter(line => line.includes(runId));
    expect(about(gone)).toEqual([`open ${ref}`, `withdrawn ${ref}`]);
    expect(about(slow)).toHaveLength(1);
  });

  test('a question of a cancelled run closes once its owner is gone, and one nobody cancelled stays', async () => {
    const store = await makeStore();
    const [cancelled, waiting] = [await running(store), await running(store)];
    const stream = await watch(
      store,
      {},
      {
        ...host,
        // Every owner is gone: a paused run is only watched for one when it was asked to stop.
        ownerLoss: async () => ({ observedStatus: 'paused' }),
      }
    );
    const isQuestion = (runId: string) => (line: AttentionStreamLine) =>
      line.type === 'attention' && line.item.ref === `${runId}:ask-1`;
    try {
      for (const runId of [cancelled, waiting]) {
        await pauseAtAttention(store, runId);
        await stream.next(isQuestion(runId));
      }
      await store.requestRunStop(cancelled, { at: '2026-12-07T04:00:00.000Z', by: null });
      await stream.next(line => line.type === 'resolved' && line.ref === `${cancelled}:ask-1`);
    } finally {
      await stream.close();
    }
    expect(stream.lines.some(ofRun(cancelled, 'owner_lost'))).toBe(true);
    expect(stream.lines.some(ofRun(waiting, 'resolved'))).toBe(false);
  });

  test("an unreadable run keeps its stall and does not keep another lost run's open", async () => {
    const store = await makeStore();
    const unreadable = await running(store);
    const orphan = await running(store);
    for (const runId of [unreadable, orphan])
      await store.setToolCallAttention(runId, 'stream', [stalledCall('stream')]);
    const died = Promise.withResolvers<void>();
    let failing = false;
    const reads: IWorkflowStore = Object.create(store);
    reads.getWorkflowRun = async id =>
      failing && id === unreadable
        ? Promise.reject(new Error('database unavailable'))
        : store.getWorkflowRun(id);
    const stream = await watch(
      reads,
      {},
      {
        ...host,
        ownerLoss: async () => {
          await died.promise;
          return { observedStatus: 'running' };
        },
      }
    );
    try {
      failing = true;
      died.resolve();
      await stream.next(ofRun(unreadable, 'owner_lost'));
      await stream.next(ofRun(orphan, 'resolved'));
      expect(stream.lines.some(ofRun(unreadable, 'resolved'))).toBe(false);
      failing = false;
      await stream.next(ofRun(unreadable, 'resolved'));
    } finally {
      await stream.close();
    }
  });

  test('a run claimed after ready, before its first event, is still watched for owner loss', async () => {
    const store = await makeStore();
    const stream = await watch(
      store,
      { bookmarkIntervalMs: 0 },
      { ...host, ownerLoss: async () => ({ observedStatus: 'running' }) }
    );
    try {
      await stream.next(line => line.type === 'ready');
      // A claim writes no event: an owner that dies here leaves nothing for the feed to deliver.
      const runId = await running(store);
      expect(await stream.next(ofRun(runId, 'owner_lost'))).toMatchObject({
        observedStatus: 'running',
      });
    } finally {
      await stream.close();
    }
  });

  test('a running row whose project cannot be read does not keep the watch from other runs', async () => {
    const store = await makeStore();
    // The scan sees nothing until all three rows exist, so it meets them in one read.
    let held = true;
    const failing: IWorkflowStore = Object.create(store);
    failing.listWorkflowRuns = async options => {
      const page = await store.listWorkflowRuns(options);
      return held ? { ...page, runs: [], total: 0 } : page;
    };
    failing.getProjectIdentity = async id =>
      id === 'unreadable'
        ? Promise.reject(new Error('database unavailable'))
        : store.getProjectIdentity(id);
    const stream = await watch(
      failing,
      { bookmarkIntervalMs: 0 },
      { ...host, ownerLoss: async () => ({ observedStatus: 'running' }) }
    );
    try {
      await stream.next(line => line.type === 'ready');
      // Unreadable rows on both sides of the claim, whichever order the store lists them in.
      await running(store, 'alpha', 'unreadable');
      const runId = await running(store);
      await running(store, 'alpha', 'unreadable');
      held = false;
      expect(await stream.next(ofRun(runId, 'owner_lost'))).toMatchObject({
        observedStatus: 'running',
      });
    } finally {
      await stream.close();
    }
  });

  test('a failed read of open asks does not keep the watch from a new claim', async () => {
    const store = await makeStore();
    let failing = false;
    const stream = await watch(
      store,
      { bookmarkIntervalMs: 0 },
      {
        ...host,
        itemsWithoutRun: async () => {
          if (failing) throw new Error('database unavailable');
          return [];
        },
        ownerLoss: async () => ({ observedStatus: 'running' }),
      }
    );
    try {
      await stream.next(line => line.type === 'ready');
      failing = true;
      const runId = await running(store);
      expect(await stream.next(ofRun(runId, 'owner_lost'))).toMatchObject({
        observedStatus: 'running',
      });
    } finally {
      await stream.close();
    }
  });

  test.each(['workflow_started', 'workflow_resumed', 'workflow_unpaused'] as const)(
    'replaying %s after owner loss does not watch the same claim again',
    async eventType => {
      const store = await makeStore();
      const start = await store.getWorkflowEventHead();
      const runId = await running(store);
      if (eventType === 'workflow_started')
        await store.createWorkflowEvent({
          workflow_run_id: runId,
          event_type: eventType,
          data: {},
        });
      else {
        if (eventType === 'workflow_resumed') await store.failWorkflowRun(runId, 'failed');
        else await store.updateWorkflowRun(runId, { status: 'paused' });
        await store.resumeWorkflowRun(runId);
      }
      const head = await store.getWorkflowEventHead();
      let held = true;
      const holding: IWorkflowStore = Object.create(store);
      holding.readWorkflowEventsAfter = (cursor, options) =>
        held
          ? Promise.resolve({ events: [], next: cursor })
          : store.readWorkflowEventsAfter(cursor, options);
      let checks = 0;
      const stream = await watch(
        holding,
        { after: start, bookmarkIntervalMs: 0 },
        {
          ...host,
          ownerLoss: async () => {
            checks++;
            return { observedStatus: 'running' };
          },
        }
      );
      try {
        await stream.next(ofRun(runId, 'owner_lost'));
        held = false;
        await stream.next(line => line.type === 'bookmark' && line.cursor === head);
      } finally {
        await stream.close();
      }
      expect(stream.lines.filter(ofRun(runId, 'owner_lost'))).toHaveLength(1);
      expect(checks).toBe(1);
      expect((await store.getWorkflowRun(runId))?.status).toBe('running');
    }
  );

  test.each(['failed', 'paused'] as const)(
    'a %s run resumed after owner loss reports the new claim loss once',
    async status => {
      const store = await makeStore();
      const runId = await running(store);
      await store.failWorkflowRun(runId, 'first failure');
      const original = await store.resumeWorkflowRun(runId);
      let held = false;
      const holding: IWorkflowStore = Object.create(store);
      holding.readWorkflowEventsAfter = (cursor, options) =>
        held
          ? Promise.resolve({ events: [], next: cursor })
          : store.readWorkflowEventsAfter(cursor, options);
      let checks = 0;
      const stream = await watch(
        holding,
        { bookmarkIntervalMs: 0 },
        {
          ...host,
          ownerLoss: async () => {
            checks++;
            return { observedStatus: 'running' };
          },
        }
      );
      try {
        await stream.next(ofRun(runId, 'owner_lost'));
        held = true;
        if (status === 'failed') await store.failWorkflowRun(runId, 'failed');
        else await store.updateWorkflowRun(runId, { status: 'paused' });
        const resumed = await store.resumeWorkflowRun(runId);
        expect(executionClaim(resumed.metadata)).not.toBe(executionClaim(original.metadata));
        const head = await store.getWorkflowEventHead();
        held = false;
        await stream.next(line => line.type === 'bookmark' && line.cursor === head);
        await stream.next(() => stream.lines.filter(ofRun(runId, 'owner_lost')).length >= 2);
      } finally {
        await stream.close();
      }
      expect(stream.lines.filter(ofRun(runId, 'owner_lost'))).toHaveLength(2);
      expect(checks).toBe(2);
    }
  );

  test('a new claim replaces a pending owner watch and ignores its late loss', async () => {
    const store = await makeStore();
    const runId = await running(store);
    let held = true;
    const holding: IWorkflowStore = Object.create(store);
    holding.readWorkflowEventsAfter = (cursor, options) =>
      held
        ? Promise.resolve({ events: [], next: cursor })
        : store.readWorkflowEventsAfter(cursor, options);
    const oldOwner = Promise.withResolvers<{ observedStatus: 'running' } | null>();
    const signals: AbortSignal[] = [];
    const stream = await watch(
      holding,
      { bookmarkIntervalMs: 0 },
      {
        ...host,
        ownerLoss: (_runId, signal) => {
          signals.push(signal);
          return signals.length === 1
            ? oldOwner.promise
            : Promise.resolve({ observedStatus: 'running' });
        },
      }
    );
    try {
      await store.failWorkflowRun(runId, 'failed');
      await store.resumeWorkflowRun(runId);
      held = false;
      await stream.next(ofRun(runId, 'owner_lost'));
      expect(signals[0].aborted).toBe(true);
      oldOwner.resolve({ observedStatus: 'running' });
      await oldOwner.promise;
    } finally {
      oldOwner.resolve(null);
      await stream.close();
    }
    expect(signals).toHaveLength(2);
    expect(stream.lines.filter(ofRun(runId, 'owner_lost'))).toHaveLength(1);
  });

  test('a failed liveness read is retried rather than dropped', async () => {
    const store = await makeStore();
    const orphan = await running(store);
    let calls = 0;
    const stream = await watch(
      store,
      {},
      {
        ...host,
        ownerLoss: () => {
          calls += 1;
          return calls === 1
            ? Promise.reject(new Error('database unavailable'))
            : Promise.resolve({ observedStatus: 'running' });
        },
      }
    );
    await stream.next(ofRun(orphan, 'owner_lost'));
    await stream.close();
    expect(calls).toBe(2);
  });

  test('a failed start after ready stops the liveness it armed', async () => {
    const store = await makeStore();
    const armed = await running(store);
    const signals: AbortSignal[] = [];
    const lines: AttentionStreamLine[] = [];
    const failing: IWorkflowStore = Object.create(store);
    failing.listWorkflowRuns = async (
      query?: Parameters<IWorkflowStore['listWorkflowRuns']>[0]
    ) => {
      const page = await store.listWorkflowRuns(query);
      // A second run whose project read fails, after the first was armed.
      const broken = { ...page.runs[0], id: 'broken', codebase_id: 'missing' };
      return { ...page, runs: [...page.runs, broken], total: page.total + 1 };
    };
    failing.getProjectIdentity = () => Promise.reject(new Error('database unavailable'));
    const rejected = await watchAttentionQueue(
      failing,
      {
        ...host,
        ownerLoss: (_runId, signal) => {
          signals.push(signal);
          return new Promise(resolve => signal.addEventListener('abort', () => resolve(null)));
        },
      },
      line => void lines.push(line),
      { scope: { kind: 'all' }, pollIntervalMs: 5, bookmarkIntervalMs: 0 }
    ).catch((error: unknown) => error);
    expect(rejected).toBeInstanceOf(Error);
    expect(signals).toHaveLength(1);
    expect(signals[0].aborted).toBe(true);
    await store.completeWorkflowRun(armed, { duration_ms: 1 });
    await Bun.sleep(30);
    expect(lines.map(line => line.type)).toEqual(['ready']);
  });

  test('a tail that cannot read its cursor stops with an error line', async () => {
    const store = await makeStore();
    let foreign = false;
    const failing: IWorkflowStore = Object.create(store);
    failing.readWorkflowEventsAfter = (cursor, options) =>
      foreign
        ? Promise.reject(new WorkflowEventCursorError())
        : store.readWorkflowEventsAfter(cursor, options);
    const stream = await watch(failing);
    foreign = true;
    expect(await stream.next(line => line.type === 'error')).toEqual({
      type: 'error',
      error: 'cursor_invalid',
    });
    foreign = false;
    await pausedAtAsk(store);
    await Bun.sleep(30);
    await stream.close();
    expect(stream.lines.at(-1)?.type).toBe('error');
  });

  test('a stream that cannot read the store sends no bookmark until a read succeeds', async () => {
    const store = await makeStore();
    let reads = 0;
    let down = true;
    const failing: IWorkflowStore = Object.create(store);
    failing.readWorkflowEventsAfter = (cursor, options) => {
      reads += 1;
      return down
        ? Promise.reject(new Error('database unavailable'))
        : store.readWorkflowEventsAfter(cursor, options);
    };
    const stream = await watch(failing, { bookmarkIntervalMs: 0 });
    while (reads < 5) await Bun.sleep(5);
    expect(stream.lines.map(line => line.type)).toEqual(['ready']);
    down = false;
    expect(await stream.next(line => line.type === 'bookmark')).toEqual({
      type: 'bookmark',
      cursor: await store.getWorkflowEventHead(),
    });
    await stream.close();
  });

  test.each(['fails', 'hangs'] as const)(
    'every level says once that a read %s, and that it reads again after what opened meanwhile',
    async how => {
      const store = await makeStore();
      const failing: IWorkflowStore = Object.create(store);
      let down = false;
      let reads = 0;
      const released = Promise.withResolvers<void>();
      failing.readWorkflowEventsAfter = async (cursor, options) => {
        reads += 1;
        if (down && how === 'fails') throw new Error('private store detail');
        if (down) await released.promise;
        return store.readWorkflowEventsAfter(cursor, options);
      };
      const stream = await watch(failing, { readCheckIntervalMs: 20 });
      try {
        down = true;
        await stream.next(line => line.type === 'degraded');
        const { runId } = await pausedAtAsk(store);
        await Bun.sleep(200);
        expect(stream.lines.map(line => line.type)).toEqual(['ready', 'degraded']);
        down = false;
        released.resolve();
        await stream.next(line => line.type === 'reading');
        // The third read from here starts only after two healthy polls finished.
        const recoveredAt = reads;
        while (reads < recoveredAt + 3) await Bun.sleep(5);
        const head = await store.getWorkflowEventHead();
        for (const level of ['quiet', 'notices', 'protocol'] as const) {
          const read = attentionWatchReader(level);
          const shown = stream.lines.flatMap(line => read(line) ?? []);
          expect(shown.filter(line => line.type !== 'ready')).toEqual([
            { type: 'degraded', reason: 'not_reading', cursor: expect.any(String), needs: 'look' },
            expect.objectContaining({ type: 'attention', needs: 'answer' }),
            { type: 'reading', cursor: head, needs: 'nothing' },
          ]);
        }
        expect(stream.lines.some(attentionOf(runId))).toBe(true);
      } finally {
        await stream.close();
      }
    }
  );

  test('a watch whose first read hangs says so before ready', async () => {
    const store = await makeStore();
    const hanging: IWorkflowStore = Object.create(store);
    const released = Promise.withResolvers<void>();
    hanging.getWorkflowEventHead = async () => {
      await released.promise;
      return store.getWorkflowEventHead();
    };
    const lines: AttentionStreamLine[] = [];
    const starting = watchAttentionQueue(hanging, host, line => void lines.push(line), {
      scope: { kind: 'all' },
      pollIntervalMs: 5,
      readCheckIntervalMs: 5,
    });
    while (lines.length === 0) await Bun.sleep(5);
    expect(lines).toEqual([{ type: 'degraded', reason: 'not_reading' }]);
    released.resolve();
    const stream = await starting;
    while (lines.length < 3) await Bun.sleep(5);
    await stream.close();
    expect(lines.map(line => line.type)).toEqual(['degraded', 'ready', 'reading']);
  });

  test('an idle watch, a read the next one repairs and a slow reader are not reported', async () => {
    const store = await makeStore();
    const failing: IWorkflowStore = Object.create(store);
    let fail = false;
    failing.readWorkflowEventsAfter = (cursor, options) => {
      if (!fail) return store.readWorkflowEventsAfter(cursor, options);
      fail = false;
      return Promise.reject(new Error('database unavailable'));
    };
    const lines: AttentionStreamLine[] = [];
    const stream = await watchAttentionQueue(
      failing,
      host,
      async line => {
        if (line.type === 'attention') await Bun.sleep(400);
        lines.push(line);
      },
      { scope: { kind: 'all' }, pollIntervalMs: 5, readCheckIntervalMs: 50 }
    );
    await Bun.sleep(300);
    fail = true;
    await Bun.sleep(100);
    expect(fail).toBe(false);
    await pausedAtAsk(store);
    await Bun.sleep(600);
    await stream.close();
    expect(lines.map(line => line.type)).toEqual(['ready', 'attention']);
  });

  test('a busy watch that cannot read the items no run holds says so', async () => {
    const store = await makeStore();
    let failing = false;
    const stream = await watch(
      store,
      { readCheckIntervalMs: 50 },
      {
        ...host,
        itemsWithoutRun: async () => {
          if (failing) throw new Error('database unavailable');
          return [];
        },
      }
    );
    try {
      failing = true;
      const lost = stream.next(line => line.type === 'degraded');
      while (!stream.lines.some(line => line.type === 'degraded')) {
        const runId = await running(store);
        await store.failWorkflowRun(runId, 'failed');
        await Bun.sleep(5);
        if (stream.lines.filter(line => line.type === 'terminal').length > 500) break;
      }
      expect(await lost).toMatchObject({ reason: 'not_reading' });
    } finally {
      await stream.close();
    }
  });

  test('an idle stream sends a bookmark at the feed position', async () => {
    const store = await makeStore();
    await running(store);
    const stream = await watch(store, { bookmarkIntervalMs: 20 });
    const bookmark = await stream.next(line => line.type === 'bookmark');
    await stream.close();
    expect(bookmark).toEqual({ type: 'bookmark', cursor: await store.getWorkflowEventHead() });
  });
});

test.each(['all', 'project'] as const)(
  'snapshot reports every unreadable row before ready (%s scope)',
  async kind => {
    const store = await makeStore();
    const { runId } = await pausedAtAsk(store, {}, 'alpha');
    const rows = await store.listAttentionQueueRows();
    const failures = ['private-run-a', 'private-run-b'].map(runId => ({
      type: 'degraded' as const,
      reason: 'run_unreadable' as const,
      runId,
    }));
    store.listAttentionQueueRows = async () => [failures[0]!, ...rows, failures[1]!];
    const branchOf = mock(async () => null);
    const get = spyOn(store, 'getWorkflowRun');
    const scope: AttentionWatchOptions['scope'] =
      kind === 'all'
        ? { kind: 'all' }
        : { kind: 'project', project: { key: '_cwd/alpha', codebaseId: null, name: 'alpha' } };
    const handle = await watch(store, { scope }, { branchOf });
    try {
      expect(handle.lines.map(line => line.type)).toEqual([
        'attention',
        'degraded',
        'degraded',
        'ready',
      ]);
      expect(handle.lines[0]).toMatchObject({
        type: 'attention',
        snapshot: true,
        item: { run: { id: runId } },
      });
      const start = await store.getWorkflowEventHead();
      for (const line of handle.lines.filter(line => line.type === 'degraded')) {
        expect(line).toEqual({
          type: 'degraded',
          reason: 'run_unreadable',
          cursor: start,
        });
      }
      expect(JSON.stringify(handle.lines)).not.toContain('private-run');
      expect(branchOf).toHaveBeenCalledTimes(1);
      expect(get.mock.calls.every(([id]) => id === runId)).toBe(true);
    } finally {
      await handle.close();
      get.mockRestore();
    }
  }
);

// Nothing stores an item without a run yet, so its source here is a fixture.
test('an item no run holds is listed, read by its ref, streamed and resolved, with no run in its path', async () => {
  const store = await makeStore();
  const paused = await pausedAtAsk(store);
  const project = { key: '_cwd/alpha', codebaseId: null, name: 'alpha' };
  const ask: AttentionQueueItemWithoutRun = {
    kind: 'ask',
    ref: 'ask:1',
    priority: false,
    project,
    revision: 1,
    labels: {},
    pausedAt: '2026-11-13T00:00:00.000Z',
    message: 'Ship the fix?',
    form: 'approval',
    options: [{ id: 'approve' }, { id: 'reject' }],
  };
  const later = { ...ask, ref: 'ask:2', message: 'And the docs?' };
  let asks = [ask];
  const withAsks: AttentionWatchHost = { ...host, itemsWithoutRun: async () => asks };
  const source = { store, ...withAsks };

  const listed = splitAttentionRead(await listAttentionQueue(source)).values;
  expect(listed.map(item => item.ref)).toEqual([`${paused.runId}:${paused.wait.pauseId}`, 'ask:1']);
  expect(await readAttentionQueueItemByRef(source, 'ask:1')).toEqual({ kind: 'found', item: ask });

  const stream = await watch(store, {}, withAsks);
  const about = (ref: string) => (line: AttentionStreamLine) =>
    (line.type === 'attention' && line.item.ref === ref) ||
    (line.type === 'resolved' && line.ref === ref);
  asks = [ask, later];
  await stream.next(about('ask:2'));
  asks = [later];
  await stream.next(line => line.type === 'resolved' && line.ref === 'ask:1');
  await stream.close();

  const cursor = expect.any(String);
  const none = { project, workflow: null, parentRunId: null };
  expect(stream.lines.filter(about('ask:1'))).toEqual([
    { type: 'attention', cursor, snapshot: true, ...none, item: ask },
    {
      type: 'resolved',
      cursor,
      ...none,
      ref: 'ask:1',
      occurrence: null,
      reason: 'no_longer_listed',
    },
  ]);
  expect(stream.lines.filter(about('ask:2'))).toEqual([
    { type: 'attention', cursor, snapshot: false, ...none, item: later },
  ]);
  // The paused run beside them stays open, and a quiet watcher is told to answer each
  // item and that the first one closed.
  expect(stream.lines.filter(line => line.type === 'resolved')).toHaveLength(1);
  const quiet = attentionWatchReader('quiet');
  expect(
    stream.lines.flatMap(line => {
      const shown = quiet(line);
      return shown === undefined ? [] : [[shown.type, shown.needs]];
    })
  ).toEqual([
    ['attention', 'answer'],
    ['attention', 'answer'],
    ['attention', 'answer'],
    ['resolved', 'nothing'],
  ]);
});

test('an open ask whose row turns unreadable stays open, with one degraded line', async () => {
  const store = await makeStore();
  const project = { key: '_cwd/alpha', codebaseId: null, name: 'alpha' };
  const ask: AttentionQueueItemWithoutRun = {
    kind: 'ask',
    ref: 'ask:1',
    priority: false,
    project,
    revision: 1,
    labels: {},
    pausedAt: '2026-11-13T00:00:00.000Z',
    message: 'Ship the fix?',
    form: 'approval',
    options: [{ id: 'approve' }, { id: 'reject' }],
    askedIn: { runId: 'r1', workflow: 'w' },
  };
  const later = { ...ask, ref: 'ask:2', askedIn: { runId: 'r2', workflow: 'w' } };
  const unreadable = { type: 'degraded', reason: 'run_unreadable', runId: 'r1' } as const;
  let asks: AttentionRead<AttentionQueueItemWithoutRun>[] = [ask];
  const stream = await watch(store, {}, { ...host, itemsWithoutRun: async () => asks });
  asks = [unreadable];
  await stream.next(line => line.type === 'degraded');
  asks = [unreadable, later];
  await stream.next(line => line.type === 'attention' && line.item.ref === 'ask:2');
  await stream.close();

  expect(stream.lines.map(line => line.type)).toEqual([
    'attention',
    'ready',
    'degraded',
    'attention',
  ]);
});

describe('items runs stopped', () => {
  const project = { key: '_cwd/alpha', codebaseId: null, name: 'alpha' };
  const stop = (runId: string): AttentionQueueItemWithoutRun => ({
    kind: 'stopped',
    ref: `stopped:${runId}`,
    priority: false,
    project,
    revision: 1,
    labels: {},
    pausedAt: '2026-11-13T00:00:00.000Z',
    stoppedIn: { runId, workflow: 'wf', outcome: null },
    summary: null,
    restart: 'record',
  });
  /**
   * A source that narrows its stops to a scope the way the queue does: the stops of the shown
   * and changed runs, and those on the items of the changed runs (`itemOf`). It records each
   * scope it is given.
   */
  const stoppedSource = (): {
    stops: AttentionQueueItemWithoutRun[];
    itemOf: Map<string, string>;
    scopes: (AttentionScope | undefined)[];
    failScoped: boolean;
    /** Called inside every whole read, as the read's own time passing. */
    duringWhole: () => void;
    host: AttentionWatchHost;
  } => {
    const state = {
      stops: [] as AttentionQueueItemWithoutRun[],
      itemOf: new Map<string, string>(),
      scopes: [] as (AttentionScope | undefined)[],
      failScoped: false,
      duringWhole: () => {},
      host,
    };
    state.host = {
      ...host,
      itemsWithoutRun: async scope => {
        if (scope !== undefined && 'item' in scope) throw new Error('a watch reads no one item');
        state.scopes.push(scope);
        if (scope === undefined) {
          state.duringWhole();
          return state.stops;
        }
        if (state.failScoped) throw new Error('database unavailable');
        const runs = new Set([...scope.shown, ...scope.changed]);
        const items = new Set(scope.changed.map(runId => state.itemOf.get(runId)));
        return state.stops.filter(item => {
          if (item.kind !== 'stopped') return false;
          const itemId = state.itemOf.get(item.stoppedIn.runId);
          return runs.has(item.stoppedIn.runId) || (itemId !== undefined && items.has(itemId));
        });
      },
    };
    return state;
  };
  const about = (ref: string, type: AttentionStreamLine['type']) => (line: AttentionStreamLine) =>
    line.type === type &&
    (line.type === 'attention' ? line.item.ref === ref : 'ref' in line && line.ref === ref);
  const ticks = async (scopes: unknown[], count: number): Promise<void> => {
    const until = scopes.length + count;
    while (scopes.length < until) await Bun.sleep(5);
  };
  const event = async (store: IWorkflowStore, runId: string): Promise<void> => {
    await store.createWorkflowEvent({
      workflow_run_id: runId,
      event_type: 'workflow_started',
      data: {},
    });
  };
  const quiet = (shown: string[]): AttentionScope => ({ shown, changed: [] });

  test('a quiet tick reads only the stops it shows', async () => {
    const store = await makeStore();
    const source = stoppedSource();
    source.stops = [stop('r1')];
    const stream = await watch(store, {}, source.host);
    try {
      await ticks(source.scopes, 3);
      // The snapshot is the one whole read.
      expect(source.scopes[0]).toBeUndefined();
      expect(source.scopes.slice(1)).toEqual(source.scopes.slice(1).map(() => quiet(['r1'])));

      // A new stop no event announces waits for the sweep.
      source.stops = [stop('r1'), stop('r2')];
      await ticks(source.scopes, 3);
      expect(stream.lines.some(about('stopped:r2', 'attention'))).toBe(false);

      // A shown stop that ended closes on the next quiet tick.
      source.stops = [stop('r2')];
      await stream.next(about('stopped:r1', 'resolved'));
      expect(source.scopes.slice(1).every(scope => scope !== undefined)).toBe(true);
    } finally {
      await stream.close();
    }
  });

  test('with an attention signal, a tick reads what commits no event only after a move', async () => {
    const store = await makeStore();
    let move: () => void = () => undefined;
    store.subscribeAttention = async onMove => {
      move = onMove;
      return async () => undefined;
    };
    const source = stoppedSource();
    source.stops = [stop('r1')];
    const stream = await watch(store, {}, source.host);
    try {
      // The snapshot and the first tick read; later quiet ticks do not, however long the
      // clock runs on between them.
      await ticks(source.scopes, 1);
      await Bun.sleep(50);
      setSystemTime(new Date(Date.now() + 10_000));
      try {
        await Bun.sleep(50);
      } finally {
        setSystemTime();
      }
      expect(source.scopes).toHaveLength(2);
      source.stops = [];
      const movedAt = Date.now();
      move();
      await stream.next(about('stopped:r1', 'resolved'));
      // The move read it at once.
      expect(Date.now() - movedAt).toBeLessThan(500);
      expect(source.scopes).toHaveLength(3);
    } finally {
      await stream.close();
    }
  });

  test('with an attention signal, a move whose read failed is read again without another', async () => {
    const store = await makeStore();
    let move: () => void = () => undefined;
    store.subscribeAttention = async onMove => {
      move = onMove;
      return async () => undefined;
    };
    const source = stoppedSource();
    source.stops = [stop('r1')];
    const stream = await watch(store, {}, source.host);
    try {
      await ticks(source.scopes, 1);
      source.stops = [];
      source.failScoped = true;
      move();
      await ticks(source.scopes, 1);
      source.failScoped = false;
      await stream.next(about('stopped:r1', 'resolved'));
    } finally {
      await stream.close();
    }
  });

  test('with an attention signal, a stop its move did not name shows at the sweep, with no other move', async () => {
    const start = Date.parse('2026-12-06T00:00:00.000Z');
    setSystemTime(new Date(start));
    const store = await makeStore();
    let move: () => void = () => undefined;
    store.subscribeAttention = async onMove => {
      move = onMove;
      return async () => undefined;
    };
    const source = stoppedSource();
    const stream = await watch(store, {}, source.host);
    try {
      await ticks(source.scopes, 1);
      // As a withdrawn restart does: the move is read by a scope that does not cover the stop.
      source.stops = [stop('r1')];
      move();
      await ticks(source.scopes, 1);
      expect(stream.lines.some(about('stopped:r1', 'attention'))).toBe(false);
      setSystemTime(new Date(start + 30_000));
      await stream.next(about('stopped:r1', 'attention'));
      // The sweep owes nothing, so a quiet install is not read again.
      const read = source.scopes.length;
      setSystemTime(new Date(start + 90_000));
      await Bun.sleep(50);
      expect(source.scopes).toHaveLength(read);
    } finally {
      await stream.close();
      setSystemTime();
    }
  });

  test('with an attention signal, a tick that delivers events reads their runs without a move', async () => {
    // The move an event's commit rings can be consumed by a read that ran before the event
    // committed; the page that delivers it must still read its run.
    const store = await makeStore();
    store.subscribeAttention = async () => async () => undefined;
    const source = stoppedSource();
    const stream = await watch(store, {}, source.host);
    try {
      await ticks(source.scopes, 1);
      const runId = await running(store);
      source.stops = [stop(runId)];
      await event(store, runId);
      await stream.next(about(`stopped:${runId}`, 'attention'));
      expect(source.scopes).toContainEqual({ shown: [], changed: [runId] });
    } finally {
      await stream.close();
    }
  });

  test("a tick with events reads the stops a change to their runs' items can show", async () => {
    const store = await makeStore();
    const source = stoppedSource();
    source.stops = [stop('r1')];
    const stream = await watch(store, {}, source.host);
    try {
      await ticks(source.scopes, 1);
      // A run starts on an item and releases the stop an earlier step left there.
      const runId = await running(store);
      source.itemOf.set(runId, 'pr-7').set('earlier', 'pr-7');
      source.stops = [stop('r1'), stop('earlier')];
      await event(store, runId);
      await stream.next(about('stopped:earlier', 'attention'));
      expect(source.scopes).toContainEqual({ shown: ['r1'], changed: [runId] });
      expect(source.scopes.slice(1).every(scope => scope !== undefined)).toBe(true);
      // Once read, the run leaves the scope.
      await ticks(source.scopes, 2);
      expect(source.scopes.at(-1)).toEqual(quiet(['r1', 'earlier']));
    } finally {
      await stream.close();
    }
  });

  test('a run whose read failed stays in the scope until one succeeds', async () => {
    const store = await makeStore();
    const source = stoppedSource();
    const stream = await watch(store, {}, source.host);
    try {
      source.failScoped = true;
      const runId = await running(store);
      source.stops = [stop(runId)];
      await event(store, runId);
      while (source.scopes.filter(scope => scope?.changed.includes(runId)).length < 3)
        await Bun.sleep(5);
      source.failScoped = false;
      await stream.next(about(`stopped:${runId}`, 'attention'));
    } finally {
      await stream.close();
    }
  });

  test('a sweep 30 seconds after the last whole read finds a stop no event announces, and logs its cost', async () => {
    const start = Date.parse('2026-12-06T00:00:00.000Z');
    setSystemTime(new Date(start));
    const logger = paths.createLogger('test');
    const info = spyOn(logger, 'info').mockImplementation(() => {});
    const log = spyOn(paths, 'createLogger').mockReturnValue(logger);
    const store = await makeStore();
    const source = stoppedSource();
    const stream = await watch(store, {}, source.host);
    try {
      source.stops = [stop('r1')];
      setSystemTime(new Date(start + 29_999));
      await ticks(source.scopes, 3);
      expect(stream.lines.some(about('stopped:r1', 'attention'))).toBe(false);
      // The sweep's whole read takes 250 ms of the controlled clock.
      source.duringWhole = () => setSystemTime(new Date(start + 30_250));
      setSystemTime(new Date(start + 30_000));
      await stream.next(about('stopped:r1', 'attention'));
      // The sweep read whole, logged what it cost, and restarted the interval.
      expect(source.scopes.filter(scope => scope === undefined)).toHaveLength(2);
      expect(info).toHaveBeenCalledWith(
        { durationMs: 250, stops: 1 },
        'workflow.attention_watch_sweep_completed'
      );
      await ticks(source.scopes, 2);
      expect(source.scopes.at(-1)).toEqual(quiet(['r1']));
    } finally {
      await stream.close();
      setSystemTime();
      log.mockRestore();
      info.mockRestore();
    }
  });

  test("a shown stop's priority shows on a quiet tick", async () => {
    const store = await makeStore();
    const source = stoppedSource();
    source.stops = [stop('r1')];
    const stream = await watch(store, {}, source.host);
    try {
      source.stops = [{ ...stop('r1'), priority: true }];
      await stream.next(
        line => line.type === 'attention' && line.item.ref === 'stopped:r1' && line.item.priority
      );
      expect(source.scopes.slice(1).every(scope => scope !== undefined)).toBe(true);
    } finally {
      await stream.close();
    }
  });
});
