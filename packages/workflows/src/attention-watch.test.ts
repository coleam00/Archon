// @archon-test-isolated
import { describe, expect, mock, spyOn, test } from 'bun:test';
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
import {
  attentionStreamLineSchema,
  watchAttentionQueue,
  type AttentionStreamLine,
  type AttentionWatchHost,
  type AttentionWatchStore,
} from './attention-watch';
import { terminalFacts } from './attention-watch-events';
import type { AttentionWatchOptions } from './engine-port';
import { createFileWorkflowStore } from './file-store';
import { splitAttentionRead, type AttentionRead } from './schemas/attention-degraded';
import type { ApprovalContext, WorkflowWaitContext } from './schemas/workflow-run';
import {
  executionClaim,
  WorkflowEventCursorError,
  workflowEventCursor,
  type IWorkflowStore,
} from './store';
import { skipFsyncInThisFile } from './file-store/test-utils';

skipFsyncInThisFile();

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

const gate = (): ApprovalContext & { pauseId: string } => ({
  nodeId: 'review',
  message: 'Ship it?',
  type: 'approval',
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
  store: AttentionWatchStore,
  options: Partial<AttentionWatchOptions> = {},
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
        { scope: { kind: 'all' }, labels: { ci: 'pr' }, pollIntervalMs: 5 }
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
        await until(() => rejected.length >= 3);
        expect(rejected.every(line => isDeepStrictEqual(line, rejected[0]))).toBe(true);
        const eventCursor = 'cursor' in rejected[0] ? rejected[0].cursor : undefined;
        expect(eventCursor).not.toBe(start);
        expect(accepted.some(line => 'cursor' in line && line.cursor === eventCursor)).toBe(false);
        accepting = true;
        await until(() =>
          accepted.some(
            line => line.type === type && 'cursor' in line && line.cursor === eventCursor
          )
        );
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
        failing.getCodebase = async id => {
          if (boundary === 'codebase') fault();
          return { id, name: 'alpha', repository_url: null, default_cwd: '/alpha', kind: 'repo' };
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
    const stream = await watch(feed);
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
      const stream = await watch(feed);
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
          expect(stream.lines.some(line => line.type === 'bookmark')).toBe(false);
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
        await store.pauseWorkflowRun(runId, gate(), undefined, {
          workflow_run_id: runId,
          event_type: 'node_suspended',
          step_name: 'work',
          data: {},
        });
        await store.updateWorkflowRun(runId, {
          metadata: { approval: undefined },
        });
      }
    };
    await pause(from, 1);
    let held = true;
    const holding: IWorkflowStore = Object.create(store);
    holding.readWorkflowEventsAfter = (cursor, options) =>
      held
        ? Promise.resolve({ events: [], next: cursor })
        : store.readWorkflowEventsAfter(cursor, options);
    const stream = await watch(holding);
    try {
      await store.resumeWorkflowRun(runId);
      await pause(to, 2);
      const expected = await readAttentionQueueItem({ store, branchOf: host.branchOf }, runId);
      held = false;
      await stream.next(() => stream.lines.filter(line => line.type === 'attention').length === 2);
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
    let seenHead = false;
    let pollAfterHead = false;
    const spied: IWorkflowStore = Object.create(store);
    spied.readWorkflowEventsAfter = async (cursor, options) => {
      const head = await store.getWorkflowEventHead();
      const page = await store.readWorkflowEventsAfter(cursor, options);
      if (page.next === head) seenHead = true;
      return page;
    };
    spied.listWorkflowRuns = async options => {
      const page = await store.listWorkflowRuns(options);
      if (seenHead) pollAfterHead = true;
      return page;
    };
    const stream = await watch(
      spied,
      {
        scope: { kind: 'project', project: { key: '_cwd/beta', codebaseId: null, name: 'beta' } },
        labels: { ci: 'pr' },
      },
      {
        ...host,
        ownerLoss: runId => {
          watched.push(runId);
          return Promise.resolve({ observedStatus: 'running' });
        },
      }
    );
    const caughtUp = async (): Promise<void> => {
      seenHead = false;
      pollAfterHead = false;
      while (!pollAfterHead) await Bun.sleep(5);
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
    expect(stream.lines.filter(line => line.type !== 'ready')).toEqual([]);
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
      const stream = await watch(holding, { labels: { ci: 'pr' } });
      const runId = await running(store);
      try {
        await store.failWorkflowRun(runId, 'node failed');
        if (batch !== 'fail and resume') await stream.next(ofRun(runId, 'terminal'));
        held = batch !== 'live';
        await store.resumeWorkflowRun(runId);
        if (batch === 'resume and complete')
          await store.completeWorkflowRun(runId, { duration_ms: 1 });
        const row = await store.getWorkflowRun(runId);
        held = false;
        if (batch === 'resume and complete') {
          await stream.next(() => stream.lines.filter(ofRun(runId, 'terminal')).length >= 2);
        } else {
          await stream.next(ofRun(runId, 'resumed'));
        }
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

        const replay = await watch(store, { after: terminal.cursor });
        try {
          if (batch === 'resume and complete') {
            await replay.next(ofRun(runId, 'terminal'));
          } else {
            await replay.next(ofRun(runId, 'resumed'));
          }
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
    const first = gate();
    await store.pauseWorkflowRun(runId, first, undefined, {
      workflow_run_id: runId,
      event_type: 'node_suspended',
      step_name: 'review',
      data: {},
    });
    await stream.next(attentionOf(runId));
    await store.resumeWorkflowRun(runId);
    expect(await stream.next(ofRun(runId, 'resolved'))).toMatchObject({
      occurrence: first.pauseId,
      reason: 'withdrawn',
    });
    const second = gate();
    await store.pauseWorkflowRun(runId, second, undefined, {
      workflow_run_id: runId,
      event_type: 'node_suspended',
      step_name: 'review',
      data: {},
    });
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
    const answeredGate = await running(store);
    const first = gate();
    await store.pauseWorkflowRun(answeredGate, first, undefined, {
      workflow_run_id: answeredGate,
      event_type: 'node_suspended',
      step_name: 'review',
      data: {},
    });
    const asked = await pausedAtAsk(store);
    const stream = await watch(holding);
    await stream.next(line => line.type === 'ready');

    // While the tail is held, each answer is followed by a write that drops it from the row,
    // so only the answer event in the page can tell answered from withdrawn.
    held = true;
    await store.resolveApprovalGate(
      answeredGate,
      { approval: { ...first, resolved: 'approved' } },
      [
        {
          event_type: 'approval_received',
          step_name: 'review',
          data: { via: 'web', occurrence: first.pauseId, decision: 'approved' },
        },
      ],
      { nodeId: first.nodeId, pauseId: first.pauseId }
    );
    await store.resumeWorkflowRun(answeredGate);
    const second = gate();
    await store.pauseWorkflowRun(answeredGate, second, undefined, {
      workflow_run_id: answeredGate,
      event_type: 'node_suspended',
      step_name: 'review',
      data: {},
    });
    await store.answerAttentionWait(asked.runId, answer(asked.wait.pauseId));
    await store.resumeWorkflowRun(asked.runId);
    await store.pauseWorkflowRunForWait(asked.runId, ask(), { kind: 'started', stepName: 'ask' });
    held = false;

    for (const [runId, occurrence, via] of [
      [answeredGate, first.pauseId, 'web'],
      [asked.runId, asked.wait.pauseId, 'cli'],
    ] as const) {
      expect(await stream.next(ofRun(runId, 'resolved'))).toMatchObject({
        occurrence,
        reason: 'answered',
        answeredVia: via,
        answeredAt: null,
      });
      await stream.next(() => stream.lines.filter(attentionOf(runId)).length === 2);
    }
    await stream.close();
    expect(
      stream.lines.filter(line => line.type === 'resolved' || line.type === 'attention')
    ).toHaveLength(6);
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
    expect(await stream.next(ofRun(orphan, 'owner_lost'))).toMatchObject({
      observedStatus: 'running',
      project: { key: '_cwd/alpha' },
      item: 'issue-7',
    });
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

  test('a run claimed after ready, before its first event, is still watched for owner loss', async () => {
    const store = await makeStore();
    const stream = await watch(
      store,
      {},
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
    failing.getCodebase = async id =>
      id === 'unreadable'
        ? Promise.reject(new Error('database unavailable'))
        : store.getCodebase(id);
    const stream = await watch(
      failing,
      {},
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
      {},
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
      let replayed = false;
      const holding: IWorkflowStore = Object.create(store);
      holding.readWorkflowEventsAfter = async (cursor, options) => {
        if (held) return { events: [], next: cursor };
        const page = await store.readWorkflowEventsAfter(cursor, options);
        if (page.next === head) replayed = true;
        return page;
      };
      let checks = 0;
      const stream = await watch(
        holding,
        { after: start },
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
        while (!replayed) await Bun.sleep(5);
        await Bun.sleep(15);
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
        {},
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
        held = false;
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
      {},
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
    failing.getCodebase = () => Promise.reject(new Error('database unavailable'));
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
      { scope: { kind: 'all' }, pollIntervalMs: 5 }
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

  test('an idle stream emits nothing after ready across a simulated hour', async () => {
    const store = await makeStore();
    await running(store);
    let now = 1_700_000_000_000;
    const nowSpy = spyOn(Date, 'now').mockImplementation(() => now);
    try {
      const stream = await watch(store, { pollIntervalMs: 5 });
      try {
        await stream.next(line => line.type === 'ready');
        for (let step = 0; step < 6; step++) {
          now += 10 * 60_000;
          await Bun.sleep(15);
        }
        expect(stream.lines.map(line => line.type)).toEqual(['ready']);
      } finally {
        await stream.close();
      }
    } finally {
      nowSpy.mockRestore();
    }
  });

  test('every emitted line carries a cursor and --after resumes without missing events', async () => {
    const store = await makeStore();
    const { runId, wait } = await pausedAtAsk(store);
    const stream = await watch(store);
    try {
      const firstAttention = await stream.next(attentionOf(runId));
      if (firstAttention.type !== 'attention') throw new Error('expected attention');
      expect(typeof firstAttention.cursor).toBe('string');

      await store.answerAttentionWait(runId, answer(wait.pauseId));
      await store.resumeWorkflowRun(runId);
      const resolved = await stream.next(ofRun(runId, 'resolved'));
      if (resolved.type !== 'resolved') throw new Error('expected resolved');
      expect(typeof resolved.cursor).toBe('string');

      const secondId = await running(store);
      await store.failWorkflowRun(secondId, 'node failed');
      const failed = await stream.next(ofRun(secondId, 'terminal'));
      expect('cursor' in failed && typeof failed.cursor === 'string').toBe(true);
      await store.resumeWorkflowRun(secondId);
      const resumed = await stream.next(ofRun(secondId, 'resumed'));
      expect('cursor' in resumed && typeof resumed.cursor === 'string').toBe(true);
      await store.completeWorkflowRun(secondId, { duration_ms: 1 });
      const completed = await stream.next(
        line => line.type === 'terminal' && line.runId === secondId && line.status === 'completed'
      );
      expect('cursor' in completed && typeof completed.cursor === 'string').toBe(true);

      const replay = await watch(store, { after: resolved.cursor });
      try {
        await replay.next(
          line => line.type === 'terminal' && line.runId === secondId && line.status === 'completed'
        );
        expect(replay.lines.filter(line => 'runId' in line && line.runId === secondId)).toEqual([
          failed,
          resumed,
          completed,
        ]);
      } finally {
        await replay.close();
      }
    } finally {
      await stream.close();
    }
  });

  test('resolved (answered) for an ask reports followUp from asks_settled and start receipts', async () => {
    const store = await makeStore();
    const runId = await running(store);
    const project = { key: '_cwd/alpha', codebaseId: null, name: 'alpha' };
    const makeAskItem = (id: string): AttentionQueueItemWithoutRun => ({
      kind: 'attention',
      ref: `ask:${id}`,
      priority: false,
      project,
      revision: 1,
      labels: {},
      pausedAt: '2026-11-13T00:00:00.000Z',
      message: 'Ship it?',
      form: 'select',
      options: [{ id: 'yes' }, { id: 'no' }],
      item: { id: 'item-1', key: 'issue-1', projectKey: '_cwd/alpha' },
      askedIn: { runId, workflow: 'wf' },
    });
    const openIds = new Set(['a1', 'a2']);
    const storedAsk = (id: string) => ({
      id,
      runId,
      itemId: 'item-1',
      workflowName: 'wf',
      position: 0,
      openedAt: '2026-11-13T00:00:00.000Z',
      ask: {
        question: 'Ship it?',
        context: 'ctx',
        options: [
          { id: 'yes', does: 'Yes', cost: 'none' },
          { id: 'no', does: 'No', cost: 'none' },
        ],
        recommendation: { option: 'yes', why: 'good' },
        artifacts: [],
      },
      closed: openIds.has(id)
        ? null
        : ({
            as: 'answered',
            answer: { decision: 'yes', text: '' },
            act: {
              via: 'cli',
              by: null,
              fromRun: null,
              at: '2026-11-13T00:05:00.000Z',
            },
          } as const),
    });

    let currentItems: AttentionQueueItemWithoutRun[] = [makeAskItem('a1'), makeAskItem('a2')];
    let openAsks = [storedAsk('a1'), storedAsk('a2')];
    const settledEvents: Array<Record<string, unknown>> = [];
    const receipts = new Map<string, unknown>();

    const askStore: IWorkflowStore = Object.create(store);
    askStore.getItemAsk = async id =>
      id === 'a1' || id === 'a2' || id === 'a3' ? storedAsk(id) : null;
    askStore.listOpenItemAsks = async () => openAsks;
    askStore.listEventsForRuns = async (runIds, types) => {
      const base = await store.listEventsForRuns(runIds, types);
      if (types?.includes('asks_settled') && runIds.includes(runId) && settledEvents.length > 0) {
        base.set(
          runId,
          settledEvents.map((data, index) => ({
            id: `ev-${String(index)}`,
            workflow_run_id: runId,
            event_type: 'asks_settled' as const,
            step_index: null,
            step_name: null,
            data,
            created_at: '2026-11-13T00:05:00.000Z',
          }))
        );
      }
      return base;
    };
    askStore.getStartReceipt = async id =>
      (receipts.get(id) as Awaited<ReturnType<NonNullable<IWorkflowStore['getStartReceipt']>>>) ??
      null;

    const stream = await watch(
      askStore,
      {},
      { ...host, itemsWithoutRun: async () => currentItems }
    );
    try {
      // Case 1: answering a1 while a2 is still open -> waiting_for_other_asks
      openIds.delete('a1');
      openAsks = [storedAsk('a2')];
      currentItems = [makeAskItem('a2')];
      const firstResolved = await stream.next(
        line => line.type === 'resolved' && line.ref === 'ask:a1'
      );
      expect(firstResolved).toMatchObject({
        type: 'resolved',
        reason: 'answered',
        followUp: { status: 'skipped', reason: 'waiting_for_other_asks' },
      });

      // Case 2: answering a2 with no matching binding -> no_matching_binding
      openIds.delete('a2');
      openAsks = [];
      settledEvents.push({ answered: 2, withdrawn: 0, receiptIds: [] });
      currentItems = [];
      const secondResolved = await stream.next(
        line => line.type === 'resolved' && line.ref === 'ask:a2'
      );
      expect(secondResolved).toMatchObject({
        type: 'resolved',
        reason: 'answered',
        followUp: { status: 'skipped', reason: 'no_matching_binding' },
      });
    } finally {
      await stream.close();
    }

    // Case 3: settled with a receipt that started a run -> started
    openIds.add('a3');
    currentItems = [makeAskItem('a3')];
    openAsks = [storedAsk('a3')];
    settledEvents.length = 0;
    receipts.set('rcpt-started', {
      id: 'rcpt-started',
      outcome: 'matched',
      reason: null,
      bindings: [
        {
          id: 'b-1',
          status: 'dispatched',
          error: null,
          intent: { launch: { workflowName: 'deploy' } },
          disposition: { status: 'admitted', runId: 'run-followup' },
        },
      ],
    });
    const stream2 = await watch(
      askStore,
      {},
      { ...host, itemsWithoutRun: async () => currentItems }
    );
    try {
      openIds.delete('a3');
      openAsks = [];
      settledEvents.push({ answered: 1, withdrawn: 0, receiptIds: ['rcpt-started'] });
      currentItems = [];
      const resolvedStarted = await stream2.next(
        line => line.type === 'resolved' && line.ref === 'ask:a3'
      );
      expect(resolvedStarted).toMatchObject({
        type: 'resolved',
        reason: 'answered',
        followUp: {
          status: 'started',
          runs: [{ runId: 'run-followup', workflow: 'deploy' }],
        },
      });
    } finally {
      await stream2.close();
    }
  });

  test('resolved (answered) emits degraded without dropping resolved when follow-up read throws, and keeps unavailable method distinct', async () => {
    const store = await makeStore();
    const runId = await running(store);
    const project = { key: '_cwd/alpha', codebaseId: null, name: 'alpha' };
    const makeAskItem = (id: string): AttentionQueueItemWithoutRun => ({
      kind: 'attention',
      ref: `ask:${id}`,
      priority: false,
      project,
      revision: 1,
      labels: {},
      pausedAt: '2026-11-13T00:00:00.000Z',
      message: 'Ship it?',
      form: 'select',
      options: [{ id: 'yes' }, { id: 'no' }],
      item: { id: 'item-1', key: 'issue-1', projectKey: '_cwd/alpha' },
      askedIn: { runId, workflow: 'wf' },
    });
    const storedAsk = (id: string, isClosed: boolean) => ({
      id,
      runId,
      itemId: 'item-1',
      workflowName: 'wf',
      position: 0,
      openedAt: '2026-11-13T00:00:00.000Z',
      ask: {
        question: 'Ship it?',
        context: 'ctx',
        options: [
          { id: 'yes', does: 'Yes', cost: 'none' },
          { id: 'no', does: 'No', cost: 'none' },
        ],
        recommendation: { option: 'yes', why: 'good' },
        artifacts: [],
      },
      closed: isClosed
        ? ({
            as: 'answered',
            answer: { decision: 'yes', text: '' },
            act: {
              via: 'cli',
              by: null,
              fromRun: null,
              at: '2026-11-13T00:05:00.000Z',
            },
          } as const)
        : null,
    });

    // 1. Thrown getStartReceipt -> still emits resolved(answered), AND emits degraded(run_unreadable).
    let items1: AttentionQueueItemWithoutRun[] = [makeAskItem('a-err')];
    let closed1 = false;
    const throwingStore: IWorkflowStore = Object.create(store);
    throwingStore.getItemAsk = async () => storedAsk('a-err', closed1);
    throwingStore.listOpenItemAsks = async () => (closed1 ? [] : [storedAsk('a-err', false)]);
    throwingStore.listEventsForRuns = async (runIds, types) => {
      const base = await store.listEventsForRuns(runIds, types);
      if (types?.includes('asks_settled') && runIds.includes(runId)) {
        base.set(runId, [
          {
            id: 'ev-settled',
            workflow_run_id: runId,
            event_type: 'asks_settled' as const,
            step_index: null,
            step_name: null,
            data: { answered: 1, withdrawn: 0, receiptIds: ['rcpt-bad'] },
            created_at: '2026-11-13T00:05:00.000Z',
          },
        ]);
      }
      return base;
    };
    throwingStore.getStartReceipt = async () => {
      throw new Error('receipt read error');
    };

    const stream1 = await watch(
      throwingStore,
      {},
      { ...host, itemsWithoutRun: async () => items1 }
    );
    try {
      closed1 = true;
      items1 = [];
      const degradedLine = await stream1.next(line => line.type === 'degraded');
      expect(degradedLine).toMatchObject({ type: 'degraded', reason: 'run_unreadable' });
      const resolvedLine = stream1.lines.find(
        line => line.type === 'resolved' && line.ref === 'ask:a-err'
      );
      expect(resolvedLine).toMatchObject({ type: 'resolved', reason: 'answered' });
      expect(
        resolvedLine && 'followUp' in resolvedLine ? resolvedLine.followUp : undefined
      ).toBeUndefined();
    } finally {
      await stream1.close();
    }

    // 2. Unavailable getStartReceipt (undefined) -> pending without degraded.
    let items2: AttentionQueueItemWithoutRun[] = [makeAskItem('a-pending')];
    let closed2 = false;
    const unavailableStore: AttentionWatchStore = Object.assign(Object.create(store), {
      getItemAsk: async () => storedAsk('a-pending', closed2),
      listOpenItemAsks: async () => (closed2 ? [] : [storedAsk('a-pending', false)]),
      listEventsForRuns: throwingStore.listEventsForRuns,
      getStartReceipt: undefined,
    });

    const stream2 = await watch(
      unavailableStore,
      {},
      { ...host, itemsWithoutRun: async () => items2 }
    );
    try {
      closed2 = true;
      items2 = [];
      const resolvedPending = await stream2.next(
        line => line.type === 'resolved' && line.ref === 'ask:a-pending'
      );
      expect(resolvedPending).toMatchObject({
        type: 'resolved',
        reason: 'answered',
        followUp: { status: 'pending', receiptIds: ['rcpt-bad'] },
      });
      expect(stream2.lines.some(line => line.type === 'degraded')).toBe(false);
    } finally {
      await stream2.close();
    }
  });

  test('held item caught-up refresh updates staleness on new activity, stays quiet when unchanged, and degrades safely on read errors', async () => {
    const store = await makeStore();
    const runId = await running(store, 'alpha');
    const pausedAt = new Date('2026-11-13T00:00:00.000Z').toISOString();
    const wait = { ...ask(), waitingSince: pausedAt };
    await store.pauseWorkflowRunForWait(runId, wait, { kind: 'started', stepName: 'ask' });

    let merge: Awaited<ReturnType<NonNullable<IWorkflowStore['getItemMerge']>>> = null;
    let shouldFailMerge = false;
    const withItem = <T extends { item_id?: string | null }>(row: T): T => ({
      ...row,
      item_id: 'item-1',
    });
    const watchStore: IWorkflowStore = Object.create(store);
    watchStore.listAttentionQueueRows = async () =>
      (await store.listAttentionQueueRows()).map(entry =>
        'id' in entry ? withItem(entry) : entry
      );
    watchStore.getWorkflowRun = async id => {
      const row = await store.getWorkflowRun(id);
      return row === null ? null : withItem(row);
    };
    watchStore.getWorkflowRunForAttention = async id => {
      const row = await store.getWorkflowRunForAttention(id);
      return row === null || !('id' in row) ? row : withItem(row);
    };
    watchStore.getItem = async id =>
      id === 'item-1' ? { id: 'item-1', projectKey: '_cwd/alpha', key: 'issue-1' } : null;
    watchStore.getItemPriority = async () => null;
    watchStore.getItemRuns = async () => null;
    watchStore.getItemMerge = async () => {
      if (shouldFailMerge) throw new Error('merge table unavailable');
      return merge;
    };

    const stream = await watch(watchStore, { pollIntervalMs: 15 }, host);
    try {
      const initialAttention = stream.lines.filter(line => line.type === 'attention');
      expect(initialAttention).toHaveLength(1);
      expect(initialAttention[0]).not.toHaveProperty('item.stale');

      // Wait a couple of polls while unchanged -> no duplicate attention lines emitted.
      await new Promise(resolve => setTimeout(resolve, 60));
      expect(stream.lines.filter(line => line.type === 'attention')).toHaveLength(1);

      // Now simulate an external merge recorded after pausedAt -> held item receives stale update.
      const mergedAt = '2026-11-13T00:10:00.000Z';
      merge = {
        change: 'https://github.com/org/repo/pull/99',
        commit: null,
        at: mergedAt,
        recordedAt: mergedAt,
        via: 'cli',
        fromRun: null,
      };
      const staleUpdate = await stream.next(
        line => line.type === 'attention' && !line.snapshot && line.item.stale !== undefined
      );
      expect(staleUpdate).toMatchObject({
        type: 'attention',
        snapshot: false,
        item: {
          ref: `${runId}:${wait.pauseId}`,
          stale: {
            reasons: ['item_activity_since_pause'],
            detectedAt: mergedAt,
          },
        },
      });

      // Subsequent unchanged polls stay quiet.
      const countAfterStale = stream.lines.filter(line => line.type === 'attention').length;
      await new Promise(resolve => setTimeout(resolve, 60));
      expect(stream.lines.filter(line => line.type === 'attention')).toHaveLength(countAfterStale);

      // Now fail getItemMerge -> preserves prior stale (no unstale emission!) and emits degraded once.
      merge = null;
      shouldFailMerge = true;
      const degradedLine = await stream.next(line => line.type === 'degraded');
      expect(degradedLine).toMatchObject({ type: 'degraded', reason: 'run_unreadable' });
      await new Promise(resolve => setTimeout(resolve, 60));
      expect(stream.lines.filter(line => line.type === 'attention')).toHaveLength(countAfterStale);
      expect(stream.lines.filter(line => line.type === 'degraded')).toHaveLength(1);
    } finally {
      await stream.close();
    }
  });

  test('ask item without run preserves stale and emits degraded once when readCurrentFacts throws after marking stale', async () => {
    const store = await makeStore();
    const runId = await running(store, 'alpha');
    const project = { key: '_cwd/alpha', codebaseId: null, name: 'alpha' };
    const askItem: AttentionQueueItemWithoutRun = {
      kind: 'attention',
      ref: 'ask:ask-facts',
      priority: false,
      project,
      revision: 1,
      labels: {},
      pausedAt: '2026-11-13T00:00:00.000Z',
      message: 'Ship it?',
      form: 'select',
      options: [{ id: 'yes' }, { id: 'no' }],
      item: { id: 'item-1', key: 'issue-1', projectKey: '_cwd/alpha' },
      askedIn: { runId, workflow: 'wf' },
    };
    const watchStore: IWorkflowStore = Object.create(store);
    watchStore.getItemRuns = async () => null;
    watchStore.getItemMerge = async () => null;
    watchStore.getItemAsk = async () => ({
      id: 'ask-facts',
      runId,
      itemId: 'item-1',
      workflowName: 'wf',
      position: 0,
      openedAt: '2026-11-13T00:00:00.000Z',
      ask: {
        question: 'Ship it?',
        context: 'ctx',
        options: [
          { id: 'yes', does: 'Yes', cost: 'none' },
          { id: 'no', does: 'No', cost: 'none' },
        ],
        recommendation: { option: 'yes', why: 'good' },
        artifacts: [],
        facts: { pr_head_sha: 'sha-1' },
      },
      closed: null,
    });

    let failFacts = false;
    const stream = await watch(
      watchStore,
      { pollIntervalMs: 15 },
      {
        ...host,
        itemsWithoutRun: async () => [askItem],
        readCurrentFacts: async () => {
          if (failFacts) throw new Error('github down');
          return { pr_head_sha: 'sha-2' };
        },
      }
    );
    try {
      expect(stream.lines[0]).toMatchObject({
        type: 'attention',
        snapshot: true,
        item: { ref: 'ask:ask-facts', stale: { reasons: ['fact_changed:pr_head_sha'] } },
      });

      failFacts = true;
      const degraded = await stream.next(line => line.type === 'degraded');
      expect(degraded).toMatchObject({ type: 'degraded', reason: 'run_unreadable' });
      await new Promise(resolve => setTimeout(resolve, 60));
      // Must NOT emit a fresh (unstale) attention line nor spam degraded lines.
      expect(stream.lines.filter(line => line.type === 'attention')).toHaveLength(1);
      expect(stream.lines.filter(line => line.type === 'degraded')).toHaveLength(1);
    } finally {
      await stream.close();
    }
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
    kind: 'attention',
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
    kind: 'attention',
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
