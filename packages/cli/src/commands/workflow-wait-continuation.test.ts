import { testHome, createTestWorkflowHost } from '../test-support/workflow-command-harness';
import { describe, it, expect, spyOn, mock } from 'bun:test';
import type { WorkflowRun, WorkflowRunStatus } from '@archon/workflows/schemas/workflow-run';
import { makeTestWorkflowWithSource } from '@archon/workflows/test-utils';
import { makeContinuationRun } from '../test-support/workflow-continuation-fixture';
import { executeResumedRun } from './workflow-run-owned';
import { RunLiveOwnerAlreadyOwnedError } from '@archon/core/services/run-live-owner';
import { WorkflowNotResumableError, WorkflowResourceBusyError } from '@archon/workflows/store';
import { supersedingRefusal, pendingDurableWait } from './workflow-wait-continuation';

describe('supersedingRefusal', () => {
  it("counts a collision on the loop's own run, directly or as a cause, and no other run's", () => {
    const collision = new RunLiveOwnerAlreadyOwnedError('run-wait', '/run.sock');
    expect(supersedingRefusal(collision, 'run-wait')?.kind).toBe('live_owner');
    expect(
      supersedingRefusal(new Error('Cannot resume workflow', { cause: collision }), 'run-wait')
        ?.kind
    ).toBe('live_owner');
    expect(supersedingRefusal(collision, 'run-other')).toBeUndefined();
  });

  it('counts a claim lost to a running row', () => {
    const lost = new Error('Cannot resume workflow', {
      cause: new WorkflowNotResumableError('run-wait', 'running'),
    });
    expect(supersedingRefusal(lost, 'run-wait')?.kind).toBe('already_continuing');
  });

  it.each(['cancelled', 'failed', 'completed'] as const)(
    "treats a lost claim on the loop's own wait as superseded at any status (%s)",
    status => {
      const lost = new Error('Cannot resume workflow', {
        cause: new WorkflowNotResumableError('run-wait', status),
      });
      expect(supersedingRefusal(lost, 'run-wait')?.kind).toBe('not_resumable');
      expect(supersedingRefusal(lost, 'run-other')).toBeUndefined();
    }
  );
});

describe("executeResumedRun — a lost claim on the loop's own wait", () => {
  // A waker (`workflow wake`, a server) admits and completes the run between this loop's
  // poll seeing the signal and its own claim: the claim's compare-and-swap loses to
  // `completed`. That is the same moved row the poll stops on, so the owner must stop
  // cleanly too (#6051).
  //
  // A first attempt is the operator's own resume: a held endpoint there may belong to an owner
  // that paused the run and is exiting, so it fails and the launcher hears the refusal (#7638).
  it.each([
    [
      'stops cleanly when the run was completed',
      new WorkflowNotResumableError('run-wait', 'completed'),
      true,
      2,
    ],
    [
      'stops cleanly when another process holds the run it let go',
      new RunLiveOwnerAlreadyOwnedError('run-wait', '/run.sock'),
      true,
      2,
    ],
    [
      'still fails on a refusal that left the wait in place',
      new WorkflowResourceBusyError('run-wait', { kind: 'run', id: 'holder' }),
      false,
      2,
    ],
    [
      "fails a first attempt whose run's endpoint is held",
      new RunLiveOwnerAlreadyOwnedError('run-wait', '/run.sock'),
      false,
      1,
    ],
    [
      'fails a first attempt that lost its claim, so its launcher hears the refusal',
      new WorkflowNotResumableError('run-wait', 'running'),
      false,
      1,
    ],
  ] as const)('%s', async (_name, refusal, stops, attempts) => {
    const discovery = await import('@archon/workflows/workflow-discovery');
    const discover = spyOn(discovery, 'discoverWorkflowsWithConfig').mockResolvedValue({
      workflows: [makeTestWorkflowWithSource({ name: 'plan' }, 'project')],
      errors: [],
    });
    const host = createTestWorkflowHost();
    host.deps.releaseRunResources = undefined;
    const codebases = await import('@archon/core/db/codebases');
    const findCodebase = spyOn(codebases, 'findCodebaseByDefaultCwd').mockResolvedValue({
      id: 'cb-wait',
      ai_assistant_type: null,
      commands: {},
      name: 'wait',
      repository_url: '',
      default_cwd: testHome,
      storage_key: null,
      kind: 'folder',
      default_branch: 'main',
      created_at: new Date(),
      updated_at: new Date(),
    });
    const wait = {
      owner: 'node' as const,
      kind: 'event' as const,
      nodeId: 'checks',
      event: 'checks.complete',
      pauseId: 'occurrence-a',
      waitingSince: new Date().toISOString(),
      resumeAt: new Date(Date.now() + 60_000).toISOString(),
      signaledAt: new Date().toISOString(),
    };
    const run: WorkflowRun = {
      id: 'run-wait',
      workflow_name: 'plan',
      status: 'paused',
      working_path: testHome,
      metadata: { wait },
      origin: null,
      conversation_id: null,
      parent_conversation_id: null,
      codebase_id: null,
      outcome: null,
      completed_outcome: null,
      user_message: 'go',
      active_phase_started_at: null,
      started_at: new Date(),
      completed_at: null,
      last_activity_at: null,
      user_id: null,
      parent_run_id: null,
      adopted_from_run_id: null,
      output_root: null,
      checkout_baseline: null,
      files_retired_at: null,
      item_id: null,
    };
    host.deps.store.getWorkflowRun = mock(async () => run);
    // The first resume pauses on the wait; the loop's own resume of it is refused.
    const resume = spyOn(host.engine, 'resume');
    if (attempts === 1) resume.mockRejectedValue(refusal);
    else
      resume
        .mockResolvedValueOnce({
          runId: run.id,
          settled: Promise.resolve({
            success: true,
            workflowRunId: run.id,
            paused: true,
            waitCursor: {
              kind: 'wait',
              nodeId: wait.nodeId,
              resumeAt: wait.resumeAt,
              pauseId: wait.pauseId,
            },
          }),
        })
        .mockRejectedValue(refusal);
    const output = spyOn(console, 'log').mockImplementation(() => {});
    try {
      const owned = executeResumedRun(host, testHome, 'plan', 'go', {
        continuationRun: { ...run, status: 'failed', metadata: {} },
        quiet: true,
      });
      if (stops) await owned;
      else await expect(owned).rejects.toThrow();
      expect(resume).toHaveBeenCalledTimes(attempts);
    } finally {
      resume.mockRestore();
      output.mockRestore();
      discover.mockRestore();
      findCodebase.mockRestore();
    }
  });
});

describe('executeResumedRun — durable wait occurrence ownership', () => {
  for (const owner of ['node', 'loop_group'] as const) {
    for (const kind of ['time', 'event'] as const) {
      for (const replacement of ['first-read', 'poll', 'none'] as const) {
        it(`keeps its ${owner} ${kind} occurrence when replacement is ${replacement}`, async () => {
          const discovery = await import('@archon/workflows/workflow-discovery');
          const discover = spyOn(discovery, 'discoverWorkflowsWithConfig').mockResolvedValue({
            workflows: [makeTestWorkflowWithSource({ name: 'plan' }, 'project')],
            errors: [],
          });
          const host = createTestWorkflowHost();
          host.deps.releaseRunResources = undefined;
          const codebases = await import('@archon/core/db/codebases');
          const findCodebase = spyOn(codebases, 'findCodebaseByDefaultCwd').mockResolvedValue({
            id: 'cb-wait',
            ai_assistant_type: null,
            commands: {},
            name: 'wait',
            repository_url: '',
            default_cwd: testHome,
            storage_key: null,
            kind: 'folder',
            default_branch: 'main',
            created_at: new Date(),
            updated_at: new Date(),
          });
          const wait = {
            owner,
            kind,
            ...(owner === 'loop_group'
              ? { bodyWaitId: 'body-wait', iteration: 2, sessionId: null, sessionProvider: null }
              : {}),
            nodeId: 'checks',
            ...(kind === 'event' ? { event: 'checks.complete' } : {}),
            pauseId: 'occurrence-a',
            waitingSince: new Date().toISOString(),
            resumeAt: '',
          };
          const run: WorkflowRun = {
            id: 'run-wait',
            workflow_name: 'plan',
            status: 'paused',
            working_path: testHome,
            metadata: { wait },
            origin: null,
            conversation_id: null,
            parent_conversation_id: null,
            codebase_id: null,
            outcome: null,
            completed_outcome: null,
            user_message: 'go',
            active_phase_started_at: null,
            started_at: new Date(),
            completed_at: null,
            last_activity_at: null,
            user_id: null,
            parent_run_id: null,
            adopted_from_run_id: null,
            output_root: null,
            checkout_baseline: null,
            files_retired_at: null,
            item_id: null,
          };
          wait.resumeAt = new Date(Date.now() + 20).toISOString();
          let reads = 0;
          host.deps.store.getWorkflowRun = mock(async () => {
            reads += 1;
            if (reads === 1 && replacement !== 'first-read') return run;
            if (reads > 1)
              clock.mockReturnValue(
                Date.parse(wait.resumeAt) -
                  (replacement === 'none' && (reads === 2 || kind === 'event') ? 1 : 0)
              );
            return {
              ...run,
              metadata: {
                wait: {
                  ...wait,
                  pauseId: replacement !== 'none' ? 'occurrence-b' : 'occurrence-a',
                  ...(kind === 'event' && (replacement !== 'none' || reads > 2)
                    ? { signaledAt: new Date().toISOString() }
                    : {}),
                },
              },
            };
          });
          // The first resume pauses on the wait; the loop's own resume continues it.
          const resume = spyOn(host.engine, 'resume')
            .mockResolvedValueOnce({
              runId: run.id,
              settled: Promise.resolve({
                success: true,
                workflowRunId: run.id,
                paused: true,
                waitCursor: {
                  kind: 'wait',
                  nodeId: wait.nodeId,
                  resumeAt: wait.resumeAt,
                  pauseId: wait.pauseId,
                },
              }),
            })
            .mockResolvedValue({
              runId: run.id,
              settled: Promise.resolve({ success: true, workflowRunId: run.id }),
            });
          const output = spyOn(console, 'log').mockImplementation(() => {});
          const clock = spyOn(Date, 'now').mockReturnValue(Date.parse(wait.resumeAt) - 20);
          try {
            await executeResumedRun(host, testHome, 'plan', 'go', {
              continuationRun: { ...run, status: 'failed', metadata: {} },
              quiet: true,
            });
            expect(reads).toBe(replacement === 'first-read' ? 1 : replacement === 'poll' ? 2 : 4);
            if (replacement !== 'none') expect(resume).toHaveBeenCalledTimes(1);
            else {
              expect(output.mock.calls.flat().join('\n')).toContain('  Usage:');
              expect(resume).toHaveBeenNthCalledWith(
                2,
                expect.objectContaining({
                  cursor: {
                    kind: 'wait',
                    nodeId: 'checks',
                    resumeAt: wait.resumeAt,
                    pauseId: 'occurrence-a',
                  },
                })
              );
            }
          } finally {
            resume.mockRestore();
            output.mockRestore();
            discover.mockRestore();
            findCodebase.mockRestore();
            clock.mockRestore();
          }
        });
      }
    }
  }
});

describe('executeResumedRun — a usage-limit wait a credential switch released', () => {
  // The clock starts six seconds before the reset, so only the 5 s poll comes before it.
  it.each([
    ['resumes at the next poll once the store lists the run as due', true, false, 'before'],
    ['sleeps to the reset while the store does not list it', false, false, 'at'],
    ['stops when the run moved to another wait, though the store lists it', true, true, 'never'],
  ] as const)('%s', async (_name, released, moved, resumes) => {
    const discovery = await import('@archon/workflows/workflow-discovery');
    const discover = spyOn(discovery, 'discoverWorkflowsWithConfig').mockResolvedValue({
      workflows: [makeTestWorkflowWithSource({ name: 'plan' }, 'project')],
      errors: [],
    });
    const host = createTestWorkflowHost();
    host.deps.releaseRunResources = undefined;
    const codebases = await import('@archon/core/db/codebases');
    const findCodebase = spyOn(codebases, 'findCodebaseByDefaultCwd').mockResolvedValue({
      id: 'cb-wait',
      ai_assistant_type: null,
      commands: {},
      name: 'wait',
      repository_url: '',
      default_cwd: testHome,
      storage_key: null,
      kind: 'folder',
      default_branch: 'main',
      created_at: new Date(),
      updated_at: new Date(),
    });
    let now = Date.now();
    const resetAt = now + 6_000;
    const wait = {
      owner: 'node' as const,
      kind: 'quota' as const,
      nodeId: 'implement',
      pauseId: 'limit-a',
      waitingSince: new Date(now).toISOString(),
      resumeAt: new Date(resetAt).toISOString(),
    };
    const cursor = {
      kind: 'wait' as const,
      nodeId: wait.nodeId,
      resumeAt: wait.resumeAt,
      pauseId: wait.pauseId,
    };
    const run = makeContinuationRun({
      id: 'run-wait',
      workflow_name: 'plan',
      status: 'paused',
      working_path: testHome,
      codebase_id: null,
      metadata: { wait },
    });
    let reads = 0;
    host.deps.store.getWorkflowRun = mock(async () => {
      reads += 1;
      return moved && reads > 1
        ? { ...run, metadata: { wait: { ...wait, pauseId: 'limit-b' } } }
        : run;
    });
    host.deps.store.listDueWorkflowContinuations = mock(async () => (released ? [run] : []));
    // When each resume was asked for; the first pauses on the limit, the loop's own completes.
    const resumedAt: number[] = [];
    const resume = spyOn(host.engine, 'resume').mockImplementation(async () => {
      resumedAt.push(now);
      return {
        runId: run.id,
        settled: Promise.resolve({
          success: true as const,
          workflowRunId: run.id,
          ...(resumedAt.length === 1 ? { paused: true as const, waitCursor: cursor } : {}),
        }),
      };
    });
    const output = spyOn(console, 'log').mockImplementation(() => {});
    const sleep = globalThis.setTimeout;
    const clock = spyOn(Date, 'now').mockImplementation(() => now);
    // The loop's sleeps, the only ones of a second or more here, pass at once.
    const timers = spyOn(globalThis, 'setTimeout').mockImplementation(((
      done: () => void,
      ms = 0
    ) =>
      ms === 5_000 || ms === 1_000
        ? sleep(() => {
            now += ms;
            done();
          }, 0)
        : sleep(done, ms)) as typeof setTimeout);
    try {
      await executeResumedRun(host, testHome, 'plan', 'go', {
        continuationRun: { ...run, status: 'failed', metadata: {} },
        quiet: true,
      });
      if (resumes === 'never') expect(resume).toHaveBeenCalledTimes(1);
      else {
        expect(resumedAt.slice(1)).toEqual([resumes === 'before' ? resetAt - 1_000 : resetAt]);
        expect(resume).toHaveBeenNthCalledWith(2, expect.objectContaining({ cursor }));
      }
    } finally {
      timers.mockRestore();
      clock.mockRestore();
      resume.mockRestore();
      output.mockRestore();
      discover.mockRestore();
      findCodebase.mockRestore();
    }
  });
});

describe('pendingDurableWait — which pauses this process owns', () => {
  const run = (status: WorkflowRunStatus, metadata: Record<string, unknown>): WorkflowRun =>
    ({ id: 'run-wait', status, metadata }) as unknown as WorkflowRun;

  it('reads the cursor for a time wait', () => {
    expect(
      pendingDurableWait(
        run('paused', {
          wait: {
            owner: 'node',
            kind: 'time',
            pauseId: 'time-occurrence',
            nodeId: 'cooldown',
            waitingSince: '2026-01-01T00:00:00.000Z',
            resumeAt: '2026-01-01T00:01:00.000Z',
          },
        })
      )
    ).toEqual({
      stepName: 'cooldown',
      cursor: {
        kind: 'wait',
        nodeId: 'cooldown',
        resumeAt: '2026-01-01T00:01:00.000Z',
        pauseId: 'time-occurrence',
      },
      context: expect.objectContaining({ kind: 'time' }),
    });
  });

  it('carries the signal of an event wait and names a loop-owned body wait', () => {
    expect(
      pendingDurableWait(
        run('paused', {
          wait: {
            owner: 'loop_group',
            nodeId: 'poll',
            bodyWaitId: 'checks',
            iteration: 2,
            sessionId: null,
            sessionProvider: null,
            kind: 'event',
            event: 'checks.complete',
            pauseId: 'checks-1',
            waitingSince: '2026-01-01T00:00:00.000Z',
            resumeAt: '2026-01-01T00:05:00.000Z',
            signaledAt: '2026-01-01T00:00:30.000Z',
          },
        })
      )
    ).toEqual({
      stepName: 'poll.checks',
      cursor: {
        kind: 'wait',
        nodeId: 'poll',
        resumeAt: '2026-01-01T00:05:00.000Z',
        pauseId: 'checks-1',
      },
      context: expect.objectContaining({ signaledAt: '2026-01-01T00:00:30.000Z' }),
    });
  });

  it('returns nothing for a running run or an attention wait', () => {
    expect(pendingDurableWait(run('running', {}))).toBeUndefined();
    expect(
      pendingDurableWait(
        run('paused', {
          wait: {
            owner: 'node',
            kind: 'attention',
            nodeId: 'await-operator',
            waitingSince: '2026-01-01T00:00:00.000Z',
            message: 'Do the outside action',
          },
        })
      )
    ).toBeUndefined();
  });
});
