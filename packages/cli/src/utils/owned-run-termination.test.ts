import { afterEach, expect, mock, spyOn, test } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { processHasExited, trackTempRoots } from '@archon/paths/test-utils';
import { runSubprocess } from '@archon/workflows/subprocess';
import { executionClaim, type IWorkflowStore } from '@archon/workflows/store';
import type { WorkflowRun } from '@archon/workflows/schemas/workflow-run';
import { createScratchWorkflowStore } from '../test-support/workflow-store';
import { registerOwnedRunTermination } from './owned-run-termination';

const trackTempRoot = trackTempRoots();
let pauses = 0;
/** Pause a running run at an attention wait at node `review`, a fresh occurrence each time. */
function pauseAtReview(
  store: Pick<IWorkflowStore, 'pauseWorkflowRunForWait'>,
  runId: string
): Promise<void> {
  pauses += 1;
  return store.pauseWorkflowRunForWait(
    runId,
    {
      owner: 'node',
      nodeId: 'review',
      kind: 'attention',
      waitingSince: new Date().toISOString(),
      message: 'Review',
      pauseId: `pause-${String(pauses)}`,
    },
    { kind: 'started', stepName: 'review' }
  );
}
const posixOnly = process.platform === 'win32' ? test.skip : test;
const strayPids: number[] = [];

async function runningRun(): Promise<WorkflowRun> {
  const store = await createScratchWorkflowStore(trackTempRoot);
  const run = await store.createWorkflowRun({ workflow_name: 'signal', user_message: '' });
  const claimed = await store.claimPendingWorkflowRun(run.id);
  if (!claimed) throw new Error('Run was not claimed');
  return claimed;
}

/** The reads and hold a signal makes of `run`; a test that expects a hold sets its own. */
function runStore(run: WorkflowRun | null) {
  return {
    getWorkflowRun: async () => run,
    listHolds: async () => ({ holds: [], allows: [] }),
    getRunAncestry: async () => [],
    getWorkflowRunsByIds: async () => (run ? [run] : []),
    listUsageHistories: async () => new Map(),
    findChildRuns: async () => [],
    setRunHold: async (): Promise<never> => {
      throw new Error('Unexpected run hold');
    },
  };
}

afterEach(() => {
  for (const pid of strayPids.splice(0)) {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      // Already gone.
    }
  }
});

async function waitUntil(label: string, check: () => boolean): Promise<void> {
  const deadline = Date.now() + 3000;
  while (!check()) {
    if (Date.now() >= deadline) throw new Error(`timed out waiting for ${label}`);
    await new Promise<void>(resolve => setTimeout(resolve, 25));
  }
}

/**
 * Register the handler, start a node whose background job outlives a root-only kill,
 * deliver SIGTERM, and report what the handler did by the time it exits.
 */
async function interruptWithNodeInFlight(
  detachedProcessOwner: boolean,
  ownsExecution = true
): Promise<{
  descendant: number;
  descendantAliveAtFail: boolean;
  settledAtFail: boolean;
  failedWith: unknown;
}> {
  const pidFile = join(trackTempRoot(mkdtempSync(join(tmpdir(), 'archon-owned-run-'))), 'pid');
  let descendant = 0;
  let descendantAliveAtFail = false;
  let failedWith: unknown;
  let settled = false;
  let settledAtFail = false;
  const teardownSignals: string[] = [];
  let exited!: () => void;
  const exitCalled = new Promise<void>(resolve => {
    exited = resolve;
  });
  const exitSpy = spyOn(process, 'exit').mockImplementation((() => {
    exited();
  }) as never);
  const run = await runningRun();
  const deregister = registerOwnedRunTermination({
    store: {
      ...runStore(
        ownsExecution ? run : { ...run, metadata: { ...run.metadata, execution_claim: 'other' } }
      ),
      failWorkflowRun: async (_runId, _error, reason) => {
        // Long enough for the executor to have seen its node settle, were it not held back.
        await new Promise<void>(resolve => setTimeout(resolve, 300));
        settledAtFail = settled;
        descendantAliveAtFail = !processHasExited(descendant);
        failedWith = reason;
        return { failed: true };
      },
    },
    runId: 'run-1',
    getExecutionClaim: () => executionClaim(run.metadata),
    logModule: 'owned-run-termination.test',
    liveOwner: {
      close: async () => undefined,
      isStopRequested: () => false,
      registerTerminationPreparation: () => () => undefined,
    },
    detachedProcessOwner,
    teardown: async signal => {
      teardownSignals.push(signal);
    },
  });
  try {
    const node = runSubprocess(
      { kind: 'host' },
      '/bin/bash',
      ['-c', `/bin/sleep 30 & echo $! > '${pidFile}'; wait`],
      {
        cwd: import.meta.dir,
        timeout: 30_000,
        env: {},
        retention: { standalone: true },
        endTreeOnTimeout: true,
      }
    );
    node.catch(() => {
      settled = true;
    });
    await waitUntil(
      'the descendant pid',
      () => existsSync(pidFile) && readFileSync(pidFile, 'utf8').trim() !== ''
    );
    descendant = Number(readFileSync(pidFile, 'utf8'));
    strayPids.push(descendant);

    process.emit('SIGTERM', 'SIGTERM');
    await exitCalled;
    expect(teardownSignals).toEqual(ownsExecution ? ['SIGTERM'] : []);

    return { descendant, descendantAliveAtFail, settledAtFail, failedWith };
  } finally {
    deregister();
    exitSpy.mockRestore();
  }
}

posixOnly(
  'an interrupt ends the in-flight node tree, then fails the run before the node settles',
  async () => {
    const result = await interruptWithNodeInFlight(false);

    expect(result.failedWith).toEqual({
      exitReason: 'process_terminated',
      signal: 'SIGTERM',
      expectedExecutionClaim: null,
      usage: { rows: [] },
    });
    expect(result.descendantAliveAtFail).toBe(false);
    expect(result.settledAtFail).toBe(false);
  }
);

posixOnly.each([false, true])(
  'an interrupt holds the run for a leftover it cannot stop before it fails it (detached: %p)',
  async detachedProcessOwner => {
    const exited = Promise.withResolvers<void>();
    const exit = spyOn(process, 'exit').mockImplementation((() => exited.resolve()) as never);
    const warning = spyOn(console, 'error').mockImplementation(() => undefined);
    const run = await runningRun();
    const order: string[] = [];
    let reason = '';
    const deregister = registerOwnedRunTermination({
      store: {
        ...runStore(run),
        setRunHold: async (runId, held) => {
          order.push('held');
          reason = held;
          return {
            id: 'set',
            target: { scope: 'run', runId },
            setBy: 'engine',
            setAt: new Date().toISOString(),
            reason: held,
            setId: 'set',
            until: null,
          };
        },
        failWorkflowRun: async () => {
          order.push('failed');
          return { failed: true };
        },
      },
      runId: run.id,
      getExecutionClaim: () => executionClaim(run.metadata),
      logModule: 'owned-run-termination.test',
      liveOwner: {
        close: async () => undefined,
        isStopRequested: () => false,
        registerTerminationPreparation: () => () => undefined,
      },
      detachedProcessOwner,
    });
    try {
      // The node ends its tree's keeper, so nothing can stop the job it leaves running.
      const { stdout } = await runSubprocess(
        { kind: 'host' },
        '/bin/bash',
        [
          '-c',
          `/bin/sleep 30 >/dev/null 2>&1 &\necho $!\nkill -9 $(ps -A -o pid= -o ppid= -o args= | awk -v me=$$ '$2 == me && /archon-keeper/ { print $1 }')`,
        ],
        {
          cwd: import.meta.dir,
          env: {},
          endTreeOnTimeout: true,
          retention: {
            logDir: trackTempRoot(mkdtempSync(join(tmpdir(), 'archon-owned-run-'))),
            workflowRunId: run.id,
            nodeId: 'start',
            label: '<bash>',
          },
        }
      );
      const leftover = Number(stdout);
      strayPids.push(leftover);

      process.emit('SIGTERM', 'SIGTERM');
      await exited.promise;

      expect(processHasExited(leftover)).toBe(false);
      expect(order).toEqual(['held', 'failed']);
      expect(reason).toContain('of node start');
    } finally {
      deregister();
      warning.mockRestore();
      exit.mockRestore();
    }
  }
);

posixOnly('a genuine interrupt also ends detached command groups', async () => {
  const result = await interruptWithNodeInFlight(true);

  expect(result.failedWith).toEqual({
    exitReason: 'process_terminated',
    signal: 'SIGTERM',
    expectedExecutionClaim: null,
    usage: { rows: [] },
  });
  expect(result.descendantAliveAtFail).toBe(false);
  expect(result.settledAtFail).toBe(false);
});

for (const detached of [false, true]) {
  posixOnly(
    `a lost execution claim preserves process trees and container cleanup (detached: ${detached})`,
    async () => {
      const result = await interruptWithNodeInFlight(detached, false);
      expect(result.failedWith).toBeUndefined();
      expect(processHasExited(result.descendant)).toBe(false);
    }
  );
}

posixOnly(
  'detached preparation leaves owner resources intact when a stop is released and retried',
  async () => {
    const { startRunLiveOwner, requestRunLiveOwnerStop } = await import(
      '@archon/core/services/run-live-owner'
    );
    const runId = `teardown-${crypto.randomUUID()}`;
    const owner = await startRunLiveOwner(runId, { detachedProcessPid: process.pid });
    let teardownCalls = 0;
    const deregister = registerOwnedRunTermination({
      store: {
        ...runStore(null),
        failWorkflowRun: async () => {
          throw new Error('Controller owns the terminal write');
        },
      },
      runId,
      getExecutionClaim: () => null,
      logModule: 'owned-run-termination.test',
      liveOwner: owner,
      detachedProcessOwner: true,
      teardown: async () => {
        teardownCalls++;
      },
    });
    try {
      for (let attempt = 0; attempt < 2; attempt++) {
        const lease = await requestRunLiveOwnerStop(runId);
        try {
          expect(await lease.commit()).toEqual({ groups: [], warnings: [] });
          expect(teardownCalls).toBe(0);
        } finally {
          lease.release();
        }
        await waitUntil('the controller to disconnect', () => !owner.isStopRequested());
      }
    } finally {
      deregister();
      await owner.close();
    }
  }
);

posixOnly(
  'a disconnected cancel controller releases command settlement instead of stranding the node',
  async () => {
    const { startRunLiveOwner, requestRunLiveOwnerStop } = await import(
      '@archon/core/services/run-live-owner'
    );
    const pids = join(trackTempRoot(mkdtempSync(join(tmpdir(), 'archon-released-stop-'))), 'pids');
    const runId = `released-${crypto.randomUUID()}`;
    const owner = await startRunLiveOwner(runId, { detachedProcessPid: process.pid });
    const deregister = registerOwnedRunTermination({
      store: {
        ...runStore(null),
        failWorkflowRun: async () => {
          throw new Error('Controller owns the terminal write');
        },
      },
      runId,
      getExecutionClaim: () => null,
      logModule: 'owned-run-termination.test',
      liveOwner: owner,
      detachedProcessOwner: true,
    });
    let settled = false;
    const node = runSubprocess(
      { kind: 'host' },
      '/bin/bash',
      ['-c', `/bin/sleep 30 & echo "$$ $!" > '${pids}'; wait`],
      { cwd: import.meta.dir, env: {}, retention: { standalone: true }, endTreeOnTimeout: true }
    ).then(
      () => undefined,
      (error: unknown) => error
    );
    void node.then(() => {
      settled = true;
    });
    try {
      await waitUntil(
        'the node pids',
        () => existsSync(pids) && readFileSync(pids, 'utf8').trim() !== ''
      );
      const [root, job] = readFileSync(pids, 'utf8').trim().split(' ').map(Number);
      strayPids.push(job);
      // Commit prepares termination (SIGKILL to the node's own group) but never stops the
      // owner: that is the controller's step, and here the controller disconnects instead.
      const lease = await requestRunLiveOwnerStop(runId);
      try {
        expect((await lease.commit())?.groups).toEqual([{ pgid: root, leaderReaped: false }]);
        await waitUntil(
          'the node group to exit',
          () => processHasExited(root) && processHasExited(job)
        );
        await new Promise<void>(resolve => setTimeout(resolve, 100));
        expect(settled).toBe(false);
      } finally {
        lease.release();
      }
      expect(await node).toMatchObject({ signal: 'SIGKILL' });
    } finally {
      deregister();
      await owner.close();
      await node;
    }
  }
);

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  for (const resumed of [false, true]) {
    test(`${signal} in-flight failure preserves a successor (predecessor resumed: ${resumed})`, async () => {
      const root = trackTempRoot(mkdtempSync(join(tmpdir(), 'archon-signal-claim-')));
      const { createFileWorkflowStore } = await import('@archon/workflows/file-store');
      const store = await createFileWorkflowStore({ root, getCodebase: async () => null });
      const run = await store.createWorkflowRun({ workflow_name: 'signal', user_message: '' });
      await store.claimPendingWorkflowRun(run.id);
      if (resumed) {
        await pauseAtReview(store, run.id);
        await store.resumeWorkflowRun(run.id);
      }
      const predecessor = await store.getWorkflowRun(run.id);
      if (!predecessor) throw new Error('Missing predecessor');
      let entered!: () => void;
      const writeEntered = new Promise<void>(resolve => {
        entered = resolve;
      });
      let release!: () => void;
      const writeReleased = new Promise<void>(resolve => {
        release = resolve;
      });
      let exited!: () => void;
      const exitCalled = new Promise<void>(resolve => {
        exited = resolve;
      });
      const exitSpy = spyOn(process, 'exit').mockImplementation((() => exited()) as never);
      const before = process.listeners(signal);
      const deregister = registerOwnedRunTermination({
        runId: run.id,
        getExecutionClaim: () => executionClaim(predecessor.metadata),
        logModule: 'owned-run-termination.test',
        store: {
          ...runStore(predecessor),
          failWorkflowRun: async (...args) => {
            entered();
            await writeReleased;
            return store.failWorkflowRun(...args);
          },
        },
        liveOwner: {
          close: async () => undefined,
          isStopRequested: () => false,
          registerTerminationPreparation: () => () => undefined,
        },
        detachedProcessOwner: false,
      });
      try {
        const handler = process.listeners(signal).find(listener => !before.includes(listener));
        expect(handler).toBeDefined();
        handler?.(signal);
        await writeEntered;
        await pauseAtReview(store, run.id);
        deregister();
        await store.resumeWorkflowRun(run.id);
        const successor = await store.getWorkflowRun(run.id);
        const events = await store.listWorkflowEvents(run.id);
        release();
        await exitCalled;
        expect(successor?.status).toBe('running');
        expect(await store.getWorkflowRun(run.id)).toEqual(successor);
        expect(await store.listWorkflowEvents(run.id)).toEqual(events);
      } finally {
        release();
        deregister();
        exitSpy.mockRestore();
      }
    });
  }
}

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  test.each(['paused', 'successor'] as const)(
    `${signal} preserves %s before predecessor retirement`,
    async state => {
      const root = trackTempRoot(mkdtempSync(join(tmpdir(), 'archon-signal-successor-')));
      const { createFileWorkflowStore } = await import('@archon/workflows/file-store');
      const store = await createFileWorkflowStore({ root, getCodebase: async () => null });
      const run = await store.createWorkflowRun({ workflow_name: 'signal', user_message: '' });
      await store.claimPendingWorkflowRun(run.id);
      let teardowns = 0;
      let exited!: () => void;
      const exitCalled = new Promise<void>(resolve => {
        exited = resolve;
      });
      const exitSpy = spyOn(process, 'exit').mockImplementation((() => exited()) as never);
      const before = process.listeners(signal);
      const deregister = registerOwnedRunTermination({
        store,
        runId: run.id,
        getExecutionClaim: () => null,
        logModule: 'owned-run-termination.test',
        liveOwner: {
          close: async () => undefined,
          isStopRequested: () => false,
          registerTerminationPreparation: () => () => undefined,
        },
        detachedProcessOwner: false,
        teardown: async () => {
          teardowns++;
        },
      });
      try {
        await pauseAtReview(store, run.id);
        if (state === 'successor') await store.resumeWorkflowRun(run.id);
        const successor = await store.getWorkflowRun(run.id);
        const events = await store.listWorkflowEvents(run.id);
        const handler = process.listeners(signal).find(listener => !before.includes(listener));
        expect(handler).toBeDefined();
        handler?.(signal);
        await exitCalled;
        expect(await store.getWorkflowRun(run.id)).toEqual(successor);
        expect(await store.listWorkflowEvents(run.id)).toEqual(events);
        expect(teardowns).toBe(0);
      } finally {
        deregister();
        exitSpy.mockRestore();
      }
    }
  );
}

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  test.each(['rejected write', 'lost claim'] as const)(
    `${signal} warns when ownership cannot authorize cleanup (%s)`,
    async failure => {
      const exited = Promise.withResolvers<void>();
      const exit = spyOn(process, 'exit').mockImplementation((() => exited.resolve()) as never);
      const warning = spyOn(console, 'error').mockImplementation(() => undefined);
      const teardown = mock(async () => undefined);
      const run = await runningRun();
      const before = process.listeners(signal);
      const deregister = registerOwnedRunTermination({
        store: {
          ...runStore({ ...run, metadata: { execution_claim: 'old-claim' } }),
          failWorkflowRun: async () => {
            if (failure === 'rejected write') throw new Error('store unavailable');
            return { failed: false };
          },
        },
        runId: 'unconfirmed-run',
        getExecutionClaim: () => 'old-claim',
        logModule: 'owned-run-termination.test',
        liveOwner: {
          close: async () => undefined,
          isStopRequested: () => false,
          registerTerminationPreparation: () => () => undefined,
        },
        detachedProcessOwner: false,
        teardown,
      });
      try {
        const handler = process.listeners(signal).find(listener => !before.includes(listener));
        expect(handler).toBeDefined();
        handler?.(signal);
        await exited.promise;
        expect(teardown).not.toHaveBeenCalled();
        expect(warning).toHaveBeenCalledWith(
          expect.stringContaining(
            `run unconfirmed-run could not be confirmed as owned on ${signal}`
          )
        );
        expect(warning).toHaveBeenCalledWith(
          expect.stringContaining('archon workflow get unconfirmed-run')
        );
        expect(exit).toHaveBeenCalledWith(1);
      } finally {
        deregister();
        warning.mockRestore();
        exit.mockRestore();
      }
    }
  );
}
