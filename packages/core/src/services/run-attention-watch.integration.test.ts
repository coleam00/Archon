// @archon-test-isolated
import { describe, expect, test } from 'bun:test';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createFileWorkflowStore } from '@archon/workflows/file-store';
import {
  isHeldByRun,
  listAttentionQueue,
  readAttentionQueueItem,
} from '@archon/workflows/attention-queue';
import { watchAttentionQueue, type AttentionStreamLine } from '@archon/workflows/attention-watch';
import { executionClaim, type IWorkflowStore } from '@archon/workflows/store';
import { trackTempRoots, testTimeout } from '@archon/paths/test-utils';
import type { WorkflowRun } from '@archon/workflows/schemas/workflow-run';
import { linkSync, renameSync, rmSync } from 'node:fs';
import { createServer, type Server, type Socket } from 'node:net';
import { hostname } from 'node:os';
import { attentionQueueSource } from '../operations/attention-queue';
import {
  RUN_LIVE_OWNER_IPC_TIMEOUT_MS,
  runLiveOwnerPath,
  startRunLiveOwner,
} from './run-live-owner';

const rows = new Map<string, WorkflowRun>();
const store = {
  getWorkflowRun: async (id: string) => rows.get(id) ?? null,
  findChildRuns: async (id: string) => [...rows.values()].filter(run => run.parent_run_id === id),
};
const { waitForRunAttention, runOwnerLossWatch } = await import('./run-attention-watch');

const localUid = process.getuid?.();
const localOwner = {
  execution_owner: {
    host: hostname(),
    pid: process.pid,
    ...(localUid === undefined ? {} : { uid: localUid }),
  },
};

function runningRun(metadata: Record<string, unknown> = localOwner): WorkflowRun {
  const run: WorkflowRun = {
    origin: { conversationId: 'conv-1' },
    id: crypto.randomUUID(),
    workflow_name: 'demo',
    conversation_id: 'conv-1',
    parent_conversation_id: null,
    codebase_id: null,
    status: 'running',
    outcome: null,
    completed_outcome: null,
    user_message: 'go',
    metadata,
    active_phase_started_at: null,
    started_at: new Date(),
    completed_at: null,
    last_activity_at: null,
    working_path: null,
    user_id: null,
    parent_run_id: null,
    adopted_from_run_id: null,
    output_root: null,
    checkout_baseline: null,
    files_retired_at: null,
    item_id: null,
  };
  rows.set(run.id, run);
  return run;
}

async function listen(server: Server, path: string): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(path, resolve);
  });
}

async function close(server: Server): Promise<void> {
  await new Promise<void>(resolve => server.close(() => resolve()));
}

describe('attention wait with a real owner endpoint', () => {
  test(
    'retries slow handshakes and later resolves on owner attention',
    async () => {
      const run = runningRun();
      const path = runLiveOwnerPath(run.id);
      const sockets = new Set<Socket>();
      const timers = new Set<ReturnType<typeof setTimeout>>();
      let requests = 0;
      let watcher: Socket | undefined;
      const server = createServer(socket => {
        sockets.add(socket);
        socket.on('error', () => undefined);
        socket.once('close', () => sockets.delete(socket));
        socket.once('data', () => {
          requests += 1;
          if (requests <= 2) {
            // Both opening probes must exceed the real IPC timeout, which used to
            // make the waiter report owner_lost before this owner recovered.
            timers.add(
              setTimeout(() => socket.end('watching\n'), RUN_LIVE_OWNER_IPC_TIMEOUT_MS + 100)
            );
          } else {
            watcher = socket;
            socket.write('watching\n');
          }
        });
      });
      await listen(server, path);
      try {
        const result = await waitForRunAttention(store, run.id, {
          pollIntervalMs: 5,
          deadlineMs: 10_000,
          onAttached: () => {
            run.status = 'completed';
            run.completed_at = new Date();
            watcher?.end('attention\n');
          },
        });
        expect(result).toMatchObject({
          kind: 'attention',
          attention: { kind: 'terminal', runId: run.id, status: 'completed' },
        });
        expect(requests).toBeGreaterThanOrEqual(3);
      } finally {
        for (const timer of timers) clearTimeout(timer);
        for (const socket of sockets) socket.destroy();
        await close(server);
        rows.delete(run.id);
        if (process.platform !== 'win32') rmSync(path, { force: true });
      }
    },
    testTimeout(15_000)
  );

  test(
    'retries pre-handshake disconnects until the explicit deadline',
    async () => {
      const run = runningRun();
      const path = runLiveOwnerPath(run.id);
      const sockets = new Set<Socket>();
      let requests = 0;
      const server = createServer(socket => {
        sockets.add(socket);
        socket.on('error', () => undefined);
        socket.once('close', () => sockets.delete(socket));
        socket.once('data', () => {
          requests += 1;
          socket.end();
        });
      });
      await listen(server, path);
      try {
        expect(
          await waitForRunAttention(store, run.id, {
            pollIntervalMs: 5,
            deadlineMs: 250,
          })
        ).toEqual({
          kind: 'deadline',
          runId: run.id,
          observedStatus: 'running',
        });
        expect(requests).toBeGreaterThanOrEqual(2);
        expect(run.status).toBe('running');
      } finally {
        for (const socket of sockets) socket.destroy();
        await close(server);
        rows.delete(run.id);
        if (process.platform !== 'win32') rmSync(path, { force: true });
      }
    },
    testTimeout(6_000)
  );

  test.each(['missing', 'refused'] as const)('reports owner_lost for a %s endpoint', async kind => {
    if (kind === 'refused' && process.platform === 'win32') return;
    const run = runningRun();
    const path = runLiveOwnerPath(run.id);
    if (kind === 'refused') {
      const server = createServer();
      await listen(server, path);
      const residue = `${path}.residue`;
      linkSync(path, residue);
      await close(server);
      renameSync(residue, path);
    }
    try {
      expect(await waitForRunAttention(store, run.id, { deadlineMs: 1000 })).toEqual({
        kind: 'owner_lost',
        runId: run.id,
        observedStatus: 'running',
        lost: { id: run.id, status: 'running' },
      });
      expect(run.status).toBe('running');
    } finally {
      rows.delete(run.id);
      if (process.platform !== 'win32') rmSync(path, { force: true });
    }
  });
});

const roots = trackTempRoots();

const stall = {
  streamId: 'stream',
  nodeId: 'inspect',
  provider: 'codex',
  toolCallId: 'call',
  name: 'shell',
  startedAt: '2026-12-07T02:30:00.000Z',
  lastProgressAt: '2026-12-07T02:36:00.000Z',
  raisedAt: '2026-12-07T03:06:00.000Z',
  thresholdMs: 1_800_000,
};

test.each([1, 2])(
  'a resume before owner read %s cannot report the new loss under the old claim',
  async heldRead => {
    const files = await createFileWorkflowStore({
      root: roots(await mkdtemp(join(tmpdir(), 'archon-owner-claim-'))),
    });
    const run = await files.createWorkflowRun({ workflow_name: 'wf', user_message: '' });
    await files.claimPendingWorkflowRun(run.id);
    await files.updateWorkflowRun(run.id, { metadata: localOwner });
    const after = await files.getWorkflowEventHead();
    const reading = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const checked = Promise.withResolvers<void>();
    const caughtUp = Promise.withResolvers<void>();
    const lines: AttentionStreamLine[] = [];
    let reads = 0;
    let checks = 0;
    let finished = 0;
    let held = true;
    const holding: IWorkflowStore = Object.create(files);
    holding.readWorkflowEventsAfter = (cursor, options) =>
      held
        ? Promise.resolve({ events: [], next: cursor })
        : files.readWorkflowEventsAfter(cursor, options);
    const ownerLoss = runOwnerLossWatch({
      findChildRuns: id => files.findChildRuns(id),
      getWorkflowRun: async id => {
        if (++reads === heldRead) {
          reading.resolve();
          await release.promise;
        }
        return files.getWorkflowRun(id);
      },
    });
    let head = after;
    const stream = await watchAttentionQueue(
      holding,
      {
        branchOf: async () => null,
        ownerLoss: async (...args) => {
          checks++;
          const result = await ownerLoss(...args);
          finished++;
          checked.resolve();
          return result;
        },
      },
      line => {
        lines.push(line);
        if (line.type === 'bookmark' && line.cursor === head && !held && finished === 2)
          caughtUp.resolve();
      },
      { scope: { kind: 'all' }, after, pollIntervalMs: 5, bookmarkIntervalMs: 0 }
    );
    try {
      await reading.promise;
      await files.failWorkflowRun(run.id, 'failed');
      const resumed = await files.resumeWorkflowRun(run.id);
      expect(executionClaim(resumed.metadata)).not.toBeNull();
      await files.updateWorkflowRun(run.id, { metadata: { ...resumed.metadata, ...localOwner } });
      head = await files.getWorkflowEventHead();
      release.resolve();
      await checked.promise;
      held = false;
      await caughtUp.promise;
    } finally {
      release.resolve();
      await stream.close();
    }
    expect(checks).toBe(2);
    expect(lines.filter(line => line.type === 'owner_lost')).toHaveLength(1);
    expect((await files.getWorkflowRun(run.id))?.status).toBe('running');
  }
);

/** A run of one tree: its parent, its recorded process, and whether an endpoint answers for it. */
interface TreeRun {
  parent?: string;
  /** Runs with the same number record the same process. */
  process: number;
  host?: string;
  answers?: true;
  stalled?: true;
  /** Left `running` without it. */
  state?: 'pending' | 'completed' | 'cancelled' | { pausedOn: string[] };
}

/** Bring a claimed run to `state`; a pending or running one stays as it is. */
async function leaveIn(
  files: IWorkflowStore,
  runId: string,
  state: TreeRun['state'],
  id: (name: string) => string
): Promise<void> {
  if (state === 'completed') await files.completeWorkflowRun(runId, { duration_ms: 1 }, undefined);
  else if (state === 'cancelled') await files.cancelWorkflowRun(runId);
  else if (typeof state === 'object')
    await files.pauseWorkflowRunForWait(
      runId,
      {
        owner: 'node',
        nodeId: 'work',
        kind: 'children',
        pauseId: 'work-1',
        waitingSince: new Date().toISOString(),
        childRunIds: state.pausedOn.map(id),
      },
      { kind: 'started', stepName: 'work' }
    );
}

/** Create `tree` in `files`; the runs' ids and names, each from the other. */
async function createTree(files: IWorkflowStore, tree: Record<string, TreeRun>) {
  const ids = new Map<string, string>();
  const id = (name: string): string => ids.get(name) ?? '';
  const nameOf = (runId: string): string =>
    [...ids].find(([, value]) => value === runId)?.[0] ?? runId;
  for (const [name, run] of Object.entries(tree)) {
    const created = await files.createWorkflowRun({
      workflow_name: 'wf',
      user_message: '',
      ...(run.parent === undefined ? {} : { parent_run_id: id(run.parent) }),
    });
    ids.set(name, created.id);
    if (run.state !== 'pending') await files.claimPendingWorkflowRun(created.id);
    const { execution_owner: owner } = localOwner;
    await files.updateWorkflowRun(created.id, {
      metadata: {
        execution_owner: { ...owner, pid: run.process, host: run.host ?? owner.host },
      },
    });
    if (run.stalled) await files.setToolCallAttention(created.id, 'stream', [stall]);
  }
  for (const [name, { state }] of Object.entries(tree)) await leaveIn(files, id(name), state, id);
  return { id, nameOf };
}

/** The runs whose stall the stream holds open after `lines`. */
function openStalls(lines: readonly AttentionStreamLine[]): string[] {
  const open = new Map<string, string>();
  for (const line of lines)
    if (line.type === 'attention' && line.item.kind === 'stalled')
      open.set(line.item.ref, line.item.run.id);
    else if (line.type === 'resolved') open.delete(line.ref);
  return [...open.values()];
}

describe('the list, the single read and the watch name the same runs for a gone owner', () => {
  test.each<{ name: string; tree: Record<string, TreeRun>; lost: string[]; stalled: string[] }>([
    {
      name: 'a parent paused on a sub-run whose process is gone: the sub-run',
      tree: {
        parent: { process: 1, state: { pausedOn: ['child'] } },
        child: { parent: 'parent', process: 2 },
      },
      lost: ['child'],
      stalled: [],
    },
    {
      name: 'a paused fan-out whose later child is gone: that child',
      tree: {
        parent: { process: 1, state: { pausedOn: ['first', 'later'] } },
        first: { parent: 'parent', process: 2, answers: true, stalled: true },
        later: { parent: 'parent', process: 3, stalled: true },
      },
      lost: ['later'],
      stalled: ['first'],
    },
    {
      name: 'a paused fan-out whose first child is gone: that child',
      tree: {
        parent: { process: 1, state: { pausedOn: ['first', 'later'] } },
        first: { parent: 'parent', process: 2, stalled: true },
        later: { parent: 'parent', process: 3, answers: true, stalled: true },
      },
      lost: ['first'],
      stalled: ['later'],
    },
    {
      name: 'a live parent and a sub-run whose own process is gone: the sub-run',
      tree: {
        parent: { process: 1, answers: true },
        child: { parent: 'parent', process: 2, stalled: true },
      },
      lost: ['child'],
      stalled: [],
    },
    {
      name: "a sub-run in its live parent's process: none",
      tree: {
        parent: { process: 1, answers: true },
        child: { parent: 'parent', process: 1, stalled: true },
      },
      lost: [],
      stalled: ['child'],
    },
    {
      name: 'a parent continued by the process of its finished sub-run, and its next sub-run: none',
      tree: {
        parent: { process: 2 },
        done: { parent: 'parent', process: 2, answers: true, state: 'completed' },
        next: { parent: 'parent', process: 2 },
      },
      lost: [],
      stalled: [],
    },
    {
      name: 'a paused parent whose finished sub-run never continued it: the parent',
      tree: {
        parent: { process: 1, state: { pausedOn: ['done'] } },
        done: { parent: 'parent', process: 2, state: 'completed' },
      },
      lost: ['parent'],
      stalled: [],
    },
    {
      name: 'a paused parent whose own live process continues it after its sub-runs finished: none',
      tree: {
        parent: { process: 1, answers: true, state: { pausedOn: ['first', 'later'] } },
        first: { parent: 'parent', process: 2, state: 'completed' },
        later: { parent: 'parent', process: 3, state: 'completed' },
      },
      lost: [],
      stalled: [],
    },
    {
      name: 'a paused parent whose only open sub-run was abandoned: the parent',
      tree: {
        parent: { process: 1, state: { pausedOn: ['done', 'abandoned'] } },
        done: { parent: 'parent', process: 2, state: 'completed' },
        abandoned: { parent: 'parent', process: 3, state: 'cancelled' },
      },
      lost: ['parent'],
      stalled: [],
    },
    {
      name: 'a pending sub-run under a live parent whose process did not make it: the sub-run',
      tree: {
        parent: { process: 1, answers: true },
        child: { parent: 'parent', process: 2, state: 'pending' },
      },
      lost: ['child'],
      stalled: [],
    },
    {
      name: 'a running parent and sub-run in one gone process: both, as each is resumed',
      tree: { parent: { process: 1 }, child: { parent: 'parent', process: 1 } },
      lost: ['child', 'parent'],
      stalled: [],
    },
    {
      name: 'a sub-run owned on another host: none, and its stall stays',
      tree: {
        parent: { process: 1, answers: true },
        child: { parent: 'parent', process: 2, host: 'other-host.invalid', stalled: true },
      },
      lost: [],
      stalled: ['child'],
    },
  ])(
    '$name',
    async ({ tree, lost, stalled }) => {
      const files = await createFileWorkflowStore({
        root: roots(await mkdtemp(join(tmpdir(), 'archon-gone-owner-'))),
      });
      const { id, nameOf } = await createTree(files, tree);
      const source = attentionQueueSource(files, {
        findLatestByCodebaseAndWorkingPath: async () => null,
        listActive: async () => [],
      });
      const listed = async (kind: 'owner_lost' | 'stalled'): Promise<string[]> =>
        (await listAttentionQueue(source))
          .flatMap(item =>
            'kind' in item && item.kind === kind && isHeldByRun(item) ? [nameOf(item.run.id)] : []
          )
          .sort();

      const owners = await Promise.all(
        Object.entries(tree).flatMap(([name, run]) =>
          run.answers ? [startRunLiveOwner(id(name))] : []
        )
      );
      const lines: AttentionStreamLine[] = [];
      let caughtUp = 0;
      const stream = await watchAttentionQueue(
        files,
        { branchOf: async () => null, ownerLoss: runOwnerLossWatch(files) },
        line => {
          lines.push(line);
          if (line.type === 'bookmark') caughtUp++;
        },
        { scope: { kind: 'all' }, pollIntervalMs: 5, bookmarkIntervalMs: 0 }
      );
      const watchedLost = (): string[] =>
        lines.flatMap(line => (line.type === 'owner_lost' ? [nameOf(line.runId)] : [])).sort();
      const watchedStalls = (): string[] => openStalls(lines).map(nameOf).sort();
      try {
        expect(await listed('owner_lost')).toEqual(lost);
        expect(await listed('stalled')).toEqual(stalled);
        for (const name of lost)
          expect(await readAttentionQueueItem(source, id(name))).toMatchObject({
            kind: 'owner_lost',
            run: { id: id(name) },
          });
        for (const name of stalled)
          expect(await readAttentionQueueItem(source, id(name))).toMatchObject({
            kind: 'stalled',
            run: { id: id(name) },
          });
        // A paused parent stands for the item of a sub-run it waits on.
        if (typeof tree.parent?.state === 'object' && lost.length + stalled.length > 0)
          expect([...lost, ...stalled]).toContain(
            nameOf((await readAttentionQueueItem(source, id('parent')))?.run.id ?? '')
          );

        const deadline = Date.now() + testTimeout(8000);
        while (watchedLost().length < lost.length || watchedStalls().length > stalled.length) {
          if (Date.now() > deadline) throw new Error(`no such lines in ${JSON.stringify(lines)}`);
          await Bun.sleep(5);
        }
        // Further passes report nothing more.
        const settled = caughtUp + 10;
        while (caughtUp < settled) await Bun.sleep(5);
        expect(watchedLost()).toEqual(lost);
        expect(watchedStalls()).toEqual(stalled);
      } finally {
        await stream.close();
        for (const owner of owners) await owner.close();
      }
    },
    testTimeout(20_000)
  );
});
