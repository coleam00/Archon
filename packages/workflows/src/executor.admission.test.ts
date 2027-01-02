// @archon-test-isolated
import {
  containerBackend,
  makeCliPlatform,
  makeDeps,
  makePlatform,
  makeRun,
  makeStore,
  makeWorkflow,
  mocked,
  mockExecuteDagWorkflow,
  mockLogFn,
  resetExecutorMocks,
  resumeOf,
  sentMessages,
  startWorkflow,
} from './executor/test-utils';
import * as checkout from './checkout-observation';
import { removeTempTree } from '@archon/paths/test-utils';
import { afterEach, beforeEach, describe, expect, it, mock, spyOn } from 'bun:test';
import { mkdtemp } from 'node:fs/promises';
import { canonicalPath } from '@archon/paths/canonical-path';
import { hostname, tmpdir } from 'node:os';
import { join } from 'path';
import type { IWorkflowPlatform } from './deps';
import type { ExecuteWorkflowOptions } from './executor';
import type { WorkflowRun } from './schemas';
import type { CheckoutObservation } from './schemas/checkout-observation';
import type { IWorkflowStore } from './store';
import {
  CheckoutHeldError,
  ConcurrencyConfigError,
  StartHeldError,
  ItemsLimitError,
  RunLimitError,
} from './store/errors';
import { currentRunScope } from './workflow-variables';
import { TerminalStatusWriteError } from './terminal-status-write';
import { WorkflowStatusReadError } from './workflow-status-read';
import { keepAwake } from './utils/keep-awake';
import { createFileWorkflowStore, commit } from './file-store';

/** How a run claims its row and its checkout: the refusal, row stamps and the checkout baseline. */

beforeEach(resetExecutorMocks);

/** A store whose claim finds `holder` in the checkout the start would work in. */
const heldStore = (holder: WorkflowRun, overrides: Partial<IWorkflowStore> = {}): IWorkflowStore =>
  makeStore({
    claimPendingWorkflowRun: mock(async (id: string) => {
      throw new CheckoutHeldError(id, holder.id, '/tmp');
    }),
    getWorkflowRun: mock(async () => holder),
    ...overrides,
  });

/** A pending `workflow:` sub-run in `/tmp`: the start that is refused a held checkout. */
const pendingSubRun = (): WorkflowRun =>
  makeRun({
    id: 'self-run',
    status: 'pending',
    parent_run_id: 'parent-run',
    working_path: '/tmp',
  });

/** Starts a sub-run whose checkout `blocker` holds and returns the message the user was sent. */
async function blockedBy(
  blocker: WorkflowRun,
  platform: IWorkflowPlatform = makePlatform()
): Promise<string> {
  const result = await startWorkflow({
    platform,
    store: heldStore(blocker),
    options: { preCreatedRun: pendingSubRun() },
  });
  expect(result.success).toBe(false);
  expect(mockExecuteDagWorkflow).not.toHaveBeenCalled();
  return sentMessages(platform)[0] ?? '';
}

describe('concurrent-run guard', () => {
  it('preserves an unsupported sibling status during shared-checkout admission', async () => {
    const error = new WorkflowStatusReadError('sibling-run', 'future-status');
    const store = makeStore({
      findChildRuns: mock(async () => {
        throw error;
      }),
    });
    const result = startWorkflow({
      store,
      workflow: makeWorkflow({ mutates_checkout: false }),
      options: {
        preCreatedRun: makeRun({
          parent_run_id: 'parent-run',
          working_path: '/tmp',
          metadata: { parent_node_id: 'fan', child_index: 0 },
        }),
      },
    });
    await expect(result).rejects.toBe(error);
    expect(store.findChildRuns).toHaveBeenCalledWith('parent-run');
    for (const write of [
      store.cancelWorkflowRun,
      store.cancelFanOutRun,
      store.failWorkflowRun,
      store.completeWorkflowRun,
      store.pauseWorkflowRunForWait,
    ]) {
      expect(write).not.toHaveBeenCalled();
    }
    expect(mockExecuteDagWorkflow).not.toHaveBeenCalled();
  });

  /** Runs `test` on a real file store. */
  async function withFileStore(
    test: (store: IWorkflowStore, root: string) => Promise<void>
  ): Promise<void> {
    const root = await mkdtemp(join(tmpdir(), 'checkout-admission-'));
    try {
      await test(await createFileWorkflowStore({ root }), root);
    } finally {
      await removeTempTree(root);
    }
  }
  const inTmp = (store: IWorkflowStore, workflow_name: string) =>
    store.createWorkflowRun({ workflow_name, user_message: '', working_path: '/tmp' });

  it('refuses a start outside its recorded checkout at once, instead of waiting for a resource', async () => {
    await withFileStore(async store => {
      // It holds the directory the start was sent to, so admission would make the start wait.
      const holder = await inTmp(store, 'holder');
      await store.claimPendingWorkflowRun(holder.id);
      const elsewhere = await store.createWorkflowRun({
        workflow_name: 'recorded',
        user_message: '',
        codebase_id: 'codebase-1',
        working_path: '/tmp/recorded-elsewhere',
      });
      const result = await startWorkflow({
        store,
        workflow: makeWorkflow({ resource: { name: 'pool' } }),
        options: { preCreatedRun: elsewhere },
      });
      expect(result).toMatchObject({
        success: false,
        error: expect.stringContaining('only in the checkout it recorded'),
      });
      expect((await store.getWorkflowRun(elsewhere.id))?.status).toBe('cancelled');
    });
  });

  it('a start that waited past five minutes never runs beside the run that took its checkout', async () => {
    await withFileStore(async (store, root) => {
      const waited = await inTmp(store, 'waited');
      await commit(root, [waited.id], async runs => {
        const run = runs.get(waited.id);
        if (!run) throw new Error('Missing waiting run');
        run.started_at = new Date(Date.now() - 600_000);
        return { result: undefined, changes: { runs: [{ run }] } };
      });
      // The later start took the checkout while the first one waited for the install hold.
      const holder = await inTmp(store, 'holder');
      await store.claimPendingWorkflowRun(holder.id);

      const platform = makePlatform();
      // It waits for the holder until it is cancelled at its first poll.
      const sleep = spyOn(Bun, 'sleep').mockImplementation(async () => {
        await store.cancelWorkflowRun(waited.id);
      });
      try {
        const result = await startWorkflow({ store, platform, options: { preCreatedRun: waited } });
        expect(result.success).toBe(false);
      } finally {
        sleep.mockRestore();
      }
      expect(mockExecuteDagWorkflow).not.toHaveBeenCalled();
      expect(sentMessages(platform).join('\n')).toContain(holder.id.slice(0, 8));
      expect((await store.getWorkflowRun(holder.id))?.status).toBe('running');
    });
  });

  it('a start that does not mutate its checkout joins the run that holds it', async () => {
    await withFileStore(async store => {
      const holder = await inTmp(store, 'holder');
      await store.claimPendingWorkflowRun(holder.id);
      const reader = await inTmp(store, 'reader');
      await startWorkflow({
        store,
        workflow: makeWorkflow({ mutates_checkout: false }),
        options: { preCreatedRun: reader },
      });
      expect(mockExecuteDagWorkflow).toHaveBeenCalledTimes(1);
    });
  });

  it('cancels its own row, only while pending, and records the holder', async () => {
    const cancelSpy = mock(async () => ({ cancelled: true }));
    const result = await startWorkflow({
      options: { preCreatedRun: pendingSubRun() },
      store: heldStore(makeRun({ id: 'other-run-456' }), {
        cancelWorkflowRun: cancelSpy,
      }),
    });
    if (result.success) throw new Error('Expected checkout refusal');
    expect(result.error).toContain('already active');
    expect(cancelSpy).toHaveBeenCalledWith(
      'self-run',
      {
        cancel_reason: 'precondition_failed',
        reason: result.error,
        held_by_run_id: 'other-run-456',
      },
      { pendingOnly: true }
    );
    // Blocked before the execution window, so keep-awake must never have fired.
    expect(keepAwake.activeCount()).toBe(0);
  });

  // Until the cancel commits the row can still be claimed, so the user is told the refusal was
  // not recorded, never that the run did not start.
  it('propagates a rolled-back self-cancellation, saying the refusal was not recorded', async () => {
    const cause = new Error('self cancellation rolled back');
    const platform = makeCliPlatform();
    const store = heldStore(makeRun({ id: 'other-run' }), {
      cancelWorkflowRun: mock(async () => {
        throw cause;
      }),
    });
    const error: unknown = await startWorkflow({
      store,
      platform,
      options: { preCreatedRun: pendingSubRun() },
    }).then(
      () => undefined,
      (error: unknown) => error
    );
    if (!(error instanceof TerminalStatusWriteError))
      throw new Error('Expected terminal write rejection');
    expect(error.cause).toBe(cause);
    const messages = sentMessages(platform);
    expect(messages).toHaveLength(1);
    expect(messages[0]).toStartWith(
      '❌ **Workflow refusal not recorded**: cancelling run self-run failed (self cancellation rolled back), so it may still be pending'
    );
    // The refusal keeps its own punctuation, and the operator is given the commands to act.
    expect(messages[0]).toContain('\nRefused because: Workflow already active on this path');
    expect(messages[0]).not.toContain('..');
    expect(messages[0]).toContain('• Inspect it: `archon workflow get self-run`');
    expect(messages[0]).toContain('• Discard it: `archon workflow abandon --run self-run`');
    expect(messages[0]).not.toContain('This worktree is in use');
    expect(store.failWorkflowRun).not.toHaveBeenCalled();
  });

  it('says nothing when the row left pending before its cancel', async () => {
    const platform = makePlatform();
    const store = heldStore(makeRun({ id: 'other-run' }), {
      cancelWorkflowRun: mock(async () => ({ cancelled: false })),
    });
    const result = await startWorkflow({
      store,
      platform,
      options: { preCreatedRun: pendingSubRun() },
    });
    if (result.success) throw new Error('Expected checkout refusal');
    expect(result.error).toBe('Workflow run is no longer pending');
    expect(sentMessages(platform)).toEqual([]);
    expect(store.failWorkflowRun).not.toHaveBeenCalled();
  });

  it('cancels before it tells the user, and a failed notification does not undo the cancel', async () => {
    const order: string[] = [];
    const store = heldStore(makeRun({ id: 'other-run' }), {
      cancelWorkflowRun: mock(async () => {
        order.push('cancel');
        return { cancelled: true };
      }),
    });
    const platform = makePlatform();
    const messages: string[] = [];
    platform.sendMessage = mock(async (_conversationId, message) => {
      messages.push(message);
      order.push('notify');
      throw new Error('unauthorized');
    });
    // A critical send retries every failure with a 1s, 2s backoff; clamp the sleep.
    const realSetTimeout = globalThis.setTimeout;
    globalThis.setTimeout = ((fn: () => void) => realSetTimeout(fn, 1)) as typeof setTimeout;
    let result: Awaited<ReturnType<typeof startWorkflow>>;
    try {
      result = await startWorkflow({
        store,
        platform,
        options: { preCreatedRun: pendingSubRun() },
      });
    } finally {
      globalThis.setTimeout = realSetTimeout;
    }
    expect(result.success).toBe(false);
    const deliveryLogs = (mockLogFn.mock.calls as unknown[][]).filter(
      call => call[1] === 'critical_message_delivery_failed'
    );
    expect(deliveryLogs).toHaveLength(1);
    expect(deliveryLogs[0]?.[0]).toMatchObject({
      conversationId: 'conv-1',
      messageLength: messages[0]?.length,
    });
    expect(deliveryLogs[0]?.[0]).not.toHaveProperty('messagePreview');
    for (const message of messages) {
      expect(JSON.stringify(deliveryLogs)).not.toContain(message.slice(0, 100));
    }
    expect(order).toEqual(['cancel', 'notify', 'notify', 'notify']);
    expect(store.cancelWorkflowRun).toHaveBeenCalledTimes(1);
    expect(store.failWorkflowRun).not.toHaveBeenCalled();
  });
});

describe('whether a retried attempt may have its checkout put back', () => {
  const proof = { envId: 'env-1', creationId: '11111111-1111-4111-8111-111111111111' };
  const claimed = (checkoutShared: boolean): IWorkflowStore =>
    makeStore({ claimPendingWorkflowRun: mock(async () => ({ ...makeRun(), checkoutShared })) });

  it.each<[string, NonNullable<Parameters<typeof startWorkflow>[0]>]>([
    ['own', { store: claimed(false), options: { ownedWorktree: proof } }],
    ['shared', { store: claimed(true), options: { ownedWorktree: proof } }],
    // An environment id alone is also what a worktree handed on from another run has.
    ['not_made_for_run', { store: claimed(false), options: { worktreeEnvId: 'env-1' } }],
  ])('is %s', async (hold, input) => {
    await startWorkflow({
      ...input,
      options: { ...input.options, preCreatedRun: makeRun({ status: 'pending' }) },
    });
    expect(mockExecuteDagWorkflow.mock.calls[0]?.[0].checkoutHold).toBe(hold as never);
  });
});

describe('guarded scratch cleanup (#6750)', () => {
  const cleanupFlag = (): unknown =>
    mockExecuteDagWorkflow.mock.calls[0]?.[0].guardedScratchCleanup;
  const claimed = (checkoutShared?: boolean): IWorkflowStore =>
    makeStore({ claimPendingWorkflowRun: mock(async () => ({ ...makeRun(), checkoutShared })) });

  const withSubrun = (isolation?: 'inherit' | 'worktree') =>
    makeWorkflow({
      nodes: [
        {
          id: 'child',
          kind: 'workflow',
          workflow: 'child-wf',
          ...(isolation ? { isolation } : {}),
        },
      ],
    });

  it.each<[string, Parameters<typeof startWorkflow>[0]]>([
    ['a run alone in a registered worktree', {}],
    ['a run whose sub-run gets a worktree of its own', { workflow: withSubrun('worktree') }],
  ])('is on for %s', async (_, input) => {
    await startWorkflow({ ...input, options: { worktreeEnvId: 'env-1' } });
    expect(cleanupFlag()).toBe(true);
  });

  it.each<[string, Parameters<typeof startWorkflow>[0]]>([
    ['a run with no registered worktree', {}],
    [
      // A paused child can resume beside the parent's later nodes.
      'a run that starts a sub-run in its own checkout',
      { workflow: withSubrun(), options: { worktreeEnvId: 'env-1' } },
    ],
    [
      'a run whose claim found the checkout shared',
      { store: claimed(true), options: { worktreeEnvId: 'env-1' } },
    ],
    [
      'a run the checkout rule did not judge',
      { store: claimed(), options: { worktreeEnvId: 'env-1' } },
    ],
    [
      'a resumed run whose claim found the checkout shared',
      {
        options: {
          ...resumeOf({ ...makeRun(), checkoutShared: true }),
          worktreeEnvId: 'env-1',
        },
      },
    ],
  ])('is off for %s', async (_, input) => {
    await startWorkflow(input);
    expect(mockExecuteDagWorkflow).toHaveBeenCalled();
    expect(cleanupFlag()).toBe(false);
  });
});

// A holder may be running, paused or admitted and still pending, and each needs its own next
// action: telling a user to "wait" on a run paused for their own approval strands them.
describe('checkout-in-use message', () => {
  const blocker = (overrides: Partial<WorkflowRun>) =>
    makeRun({ id: 'abc12345-rest-of-uuid', workflow_name: 'archon-implement', ...overrides });

  it('names the running blocker, its duration and short id, and what to do next', async () => {
    const message = await blockedBy(
      blocker({
        started_at: new Date(Date.now() - 4 * 3600_000),
        active_phase_started_at: new Date(Date.now() - 125000),
      })
    );
    expect(message).toContain('archon-implement');
    expect(message).toContain('abc12345');
    expect(message).toContain('2m5s');
    expect(message).toContain('Wait for it to finish');
    expect(message).toContain('archon workflow status');
    expect(message).toContain('archon workflow cancel --run abc12345-rest-of-uuid');
    expect(message).toContain('archon workflow abandon --run abc12345-rest-of-uuid');
    expect(message).toContain('--branch');
  });

  it.each([
    [500, '500ms'],
    [1500, '1.5s'],
    [90000, '1m30s'],
    [119500, '2m0s'],
  ])('shows the shared duration policy for a blocker at %s ms', async (elapsed, expected) => {
    const now = Date.UTC(2026, 9, 15, 12);
    const clock = spyOn(Date, 'now').mockReturnValue(now);
    try {
      const message = await blockedBy(blocker({ started_at: new Date(now - elapsed) }));
      expect(message).toContain(`running ${expected},`);
    } finally {
      clock.mockRestore();
    }
  });

  it.each(['event', 'time'] as const)(
    'describes a durable %s wait without offering human approval actions',
    async kind => {
      const resumeAt = '2026-10-06T12:00:00.000Z';
      const message = await blockedBy(
        blocker({
          status: 'paused',
          metadata: {
            wait: {
              owner: 'node',
              nodeId: 'wait-for-checks',
              kind,
              pauseId: 'checks-1',
              waitingSince: '2026-10-05T12:00:00.000Z',
              resumeAt,
              ...(kind === 'event' ? { event: 'checks.complete' } : {}),
            },
          },
        })
      );
      expect(message).toContain('This worktree is in use');
      expect(message).toContain(resumeAt);
      expect(message).toContain('Wait until');
      expect(message).toContain('archon workflow status');
      expect(message).toContain('archon workflow abandon --run abc12345-rest-of-uuid');
      expect(message).toContain('--branch <other>');
      for (const absent of [
        'user input',
        'Approve',
        'Reject',
        'archon workflow approve',
        'archon workflow reject',
      ])
        expect(message).not.toContain(absent);
      if (kind === 'event') {
        expect(message).toContain('waiting for event `checks.complete`');
        expect(message).toContain('Signal');
        expect(message).toContain('abc12345-rest-of-uuid');
      } else {
        expect(message).toContain('waiting until');
        expect(message).not.toContain('Signal');
      }
    }
  );

  it('offers only inspect and abandon for a wait an older version recorded without a pause id', async () => {
    const message = await blockedBy(
      blocker({
        status: 'paused',
        metadata: {
          wait: {
            owner: 'node',
            nodeId: 'wait-for-access',
            kind: 'attention',
            waitingSince: '2026-10-05T12:00:00.000Z',
            message: 'Restore repository access',
          },
        },
      })
    );
    expect(message).toContain('archon workflow get abc12345');
    expect(message).toContain('archon workflow abandon --run abc12345-rest-of-uuid');
    for (const absent of ['answer --ref', 'workflow resume', 'legacy:'])
      expect(message).not.toContain(absent);
  });

  it('names an approval wait and how to answer it', async () => {
    const message = await blockedBy(
      blocker({
        status: 'paused',
        metadata: {
          wait: {
            owner: 'node',
            nodeId: 'review',
            kind: 'attention',
            form: 'approval',
            pauseId: 'review-1',
            waitingSince: '2026-10-05T12:00:00.000Z',
            message: 'Approve?',
          },
        },
      })
    );
    expect(message).toContain('paused, needs attention');
    expect(message).toMatch(/archon workflow answer --ref abc12345\S*:review-1 --choose approve/);
    expect(message).toMatch(/archon workflow answer --ref abc12345\S*:review-1 --choose reject/);
    expect(message).toContain('archon workflow abandon --run abc12345-rest-of-uuid');
    expect(message).toContain('--branch <other>');
    expect(message).not.toContain('Wait for it to finish');
  });

  it('offers resume, not an answer, for an operator-paused run with a stale wait', async () => {
    const message = await blockedBy(
      blocker({
        status: 'paused',
        metadata: {
          pause_cause: 'operator',
          operator_pause: {
            requested: { by: null, via: 'cli', at: '2026-10-05T12:00:00.000Z' },
            pausedAt: '2026-10-05T12:01:00.000Z',
          },
          wait: {
            owner: 'node',
            nodeId: 'review',
            kind: 'attention',
            form: 'approval',
            pauseId: 'review-1',
            waitingSince: '2026-10-05T12:00:00.000Z',
            message: 'Approve?',
          },
        },
      })
    );
    expect(message).toContain('paused by an operator');
    expect(message).not.toContain('answer --ref');
    expect(message).toContain('archon workflow resume --run abc12345-rest-of-uuid');
    expect(message).toContain('archon workflow abandon --run abc12345-rest-of-uuid');
    for (const absent of ['user input', 'archon workflow approve', 'archon workflow reject'])
      expect(message).not.toContain(absent);
  });

  it('names the sub-runs a parent waits on instead of offering an answer', async () => {
    const message = await blockedBy(
      blocker({
        status: 'paused',
        metadata: {
          wait: {
            owner: 'node',
            nodeId: 'work',
            kind: 'children',
            pauseId: 'work-1',
            waitingSince: '2026-10-05T12:00:00.000Z',
            childRunIds: ['child-1', 'child-2'],
            unspawnedItems: 0,
          },
        },
      })
    );
    expect(message).toContain('paused waiting on sub-runs');
    for (const id of ['child-1', 'child-2']) expect(message).toContain(`\`${id}\``);
    expect(message).toContain('archon workflow status`');
    expect(message).toContain('archon workflow abandon --run abc12345-rest-of-uuid');
    for (const absent of ['user input', 'answer --ref']) expect(message).not.toContain(absent);
  });

  it('spells commands the way the platform says (the CLI adapter)', async () => {
    const message = await blockedBy(
      blocker({ started_at: new Date(Date.now() - 125000) }),
      makeCliPlatform()
    );
    expect(message).toContain('archon workflow cancel --run abc12345-rest-of-uuid');
    expect(message).toContain('archon workflow abandon --run abc12345-rest-of-uuid');
    expect(message).not.toContain('/workflow ');
  });

  it('offers no cancel for a pending blocker, which has nothing executing yet', async () => {
    const message = await blockedBy(
      blocker({ status: 'pending', started_at: new Date(Date.now() - 5000) }),
      makeCliPlatform()
    );
    expect(message).toContain('starting');
    expect(message).toContain('archon workflow abandon --run abc12345-rest-of-uuid');
    expect(message).not.toContain('workflow cancel');
  });

  it('offers inspect, abandon and cancel but no answer for a pause nothing describes', async () => {
    const message = await blockedBy(blocker({ status: 'paused' }), makeCliPlatform());
    expect(message).toContain('archon workflow get abc12345');
    expect(message).not.toContain('answer --ref');
    // Its row cannot say whether a node beside the gate still runs: abandon is refused if so.
    expect(message).toContain('archon workflow abandon --run abc12345-rest-of-uuid');
    expect(message).toContain('archon workflow cancel --run abc12345-rest-of-uuid');
  });
});

describe('run row stamps', () => {
  it.each(['fresh', 'precreated', 'resume'] as const)(
    'persists creation proof only on %s invocation',
    async mode => {
      const store = makeStore();
      const original = {
        envId: 'env-original',
        creationId: '58e2e55c-b565-4cca-8786-4bc9b86d6fa8',
      };
      const incoming = { envId: 'env-new', creationId: 'c226ac7a-33cb-4ae0-aa9f-f07df1141dde' };
      const prior = makeRun({
        status: mode === 'precreated' ? 'pending' : 'running',
        metadata: { owned_worktree: original },
      });
      const options: ExecuteWorkflowOptions =
        mode === 'fresh'
          ? { ownedWorktree: incoming }
          : {
              ownedWorktree: incoming,
              ...(mode === 'resume' ? resumeOf(prior) : { preCreatedRun: prior }),
            };
      await startWorkflow({ store, cwd: '/repo', options });
      if (mode === 'fresh') {
        expect(store.createWorkflowRun).toHaveBeenCalledWith(
          expect.objectContaining({
            metadata: expect.objectContaining({ owned_worktree: incoming }),
          })
        );
        return;
      }
      const proofWrites = mocked(store.updateWorkflowRun).mock.calls.flatMap(([, update]) =>
        update.metadata?.owned_worktree === undefined ? [] : [update.metadata.owned_worktree]
      );
      expect(proofWrites).toEqual(mode === 'precreated' ? [incoming] : []);
      expect(prior.metadata.owned_worktree).toEqual(original);
    }
  );

  describe('execution owner record (#2325)', () => {
    const uid = process.getuid?.();
    const owner = {
      execution_owner: {
        host: hostname(),
        pid: process.pid,
        ...(uid === undefined ? {} : { uid }),
      },
    };

    it('stamps this process on a run it creates', async () => {
      const store = makeStore();
      await startWorkflow({ store });
      expect(store.createWorkflowRun).toHaveBeenCalledWith(
        expect.objectContaining({ metadata: expect.objectContaining(owner) })
      );
    });
    // A pre-created row and a resumed one get their owner from the store, in the update
    // that claims or resumes them (store conformance: `the claim and every resume record`).
  });

  // #2872: admission writes the row before its executor starts, so `Started` names a
  // queryable run. Only the executor knows the checkout, so it fills the path in.
  it('leaves the working path of a pre-created row to its claim', async () => {
    const store = makeStore();
    await startWorkflow({
      store,
      cwd: '/tmp/worktree',
      options: { preCreatedRun: makeRun({ id: 'pending-run', status: 'pending' }) },
    });
    // In canonical form: the claim records the directory, however it was reached.
    expect(store.claimPendingWorkflowRun).toHaveBeenCalledWith(
      'pending-run',
      await canonicalPath('/tmp/worktree'),
      expect.anything()
    );
    expect(store.updateWorkflowRun).toHaveBeenCalled();
    expect(store.updateWorkflowRun).not.toHaveBeenCalledWith(
      'pending-run',
      expect.objectContaining({ working_path: expect.anything() })
    );
  });

  // Without this stamp a resume of a detached container run (#2872) would silently restart
  // in place on the live root instead of rediscovering its container.
  it('stamps container isolation onto a fresh pre-created row', async () => {
    const store = makeStore();
    await startWorkflow({
      store,
      cwd: '/tmp/ops',
      options: {
        preCreatedRun: makeRun({ id: 'pending-run', status: 'pending' }),
        execContext: { kind: 'container', containerId: 'cid' },
        container: { envId: 'env-x', writeBack: 'approve', backend: containerBackend() },
      },
    });
    expect(store.updateWorkflowRun).toHaveBeenCalledWith(
      'pending-run',
      expect.objectContaining({
        metadata: expect.objectContaining({ isolation: 'container', isolation_env_id: 'env-x' }),
      })
    );
  });
});

describe('run checkout baseline (#3305)', () => {
  const commit = 'a'.repeat(40);
  /** A baseline the store holds, at another commit than the sampler reads. */
  const stored: CheckoutObservation = {
    kind: 'git',
    sampledAt: new Date().toISOString(),
    commit: 'c'.repeat(40),
    tree: 'd'.repeat(40),
    worktree: { status: 'clean' },
  };
  let repo: string;
  let sampler: ReturnType<typeof spyOn<typeof checkout, 'sampleCheckout'>>;

  beforeEach(async () => {
    repo = await mkdtemp(join(tmpdir(), 'archon-run-baseline-'));
    sampler = spyOn(checkout, 'sampleCheckout').mockResolvedValue({
      observation: {
        kind: 'git',
        sampledAt: new Date().toISOString(),
        commit,
        tree: 'b'.repeat(40),
      },
      worktree: { status: 'clean' },
    });
  });

  afterEach(async () => {
    sampler.mockRestore();
    await removeTempTree(repo);
  });

  it('records one baseline after the execution claim and before the first node', async () => {
    const order: string[] = [];
    const store = makeStore({
      claimPendingWorkflowRun: mock(async () => {
        order.push('claim');
        return makeRun();
      }),
      recordWorkflowRunCheckoutBaseline: mock(
        async (_id: string, baseline: CheckoutObservation) => {
          order.push('baseline');
          return baseline;
        }
      ),
    });
    mockExecuteDagWorkflow.mockImplementationOnce(async () => {
      order.push('first node');
      return undefined;
    });

    await startWorkflow({ store, cwd: repo, options: { cutFromCommit: commit } });

    expect(order).toEqual(['claim', 'baseline', 'first node']);
    expect(sampler).toHaveBeenCalledTimes(1);
    expect(sampler).toHaveBeenCalledWith(repo, { kind: 'host' });
    // The claim carries the checkout so a pre-created row without a path is fenced by it.
    const at = await canonicalPath(repo);
    expect(store.claimPendingWorkflowRun).toHaveBeenCalledWith('run-123', at, {
      mutatesCheckout: true,
      spellings: [at],
    });
    expect(store.recordWorkflowRunCheckoutBaseline).toHaveBeenCalledTimes(1);
    expect(store.recordWorkflowRunCheckoutBaseline).toHaveBeenCalledWith(
      'run-123',
      expect.objectContaining({
        kind: 'git',
        commit,
        cutFromCommit: commit,
        worktree: { status: 'clean' },
      })
    );
  });

  it("gives nodes the persisted baseline's commit, not the sampled one", async () => {
    const store = makeStore({ recordWorkflowRunCheckoutBaseline: mock(async () => stored) });
    let startCommit: string | null | undefined;
    mockExecuteDagWorkflow.mockImplementationOnce(async () => {
      startCommit = currentRunScope()?.startCommit;
      return undefined;
    });
    await startWorkflow({ store, cwd: repo });
    expect(startCommit).toBe('c'.repeat(40));
  });

  it('a resume never records a baseline of its own and keeps the stored start commit', async () => {
    const store = makeStore();
    let startCommit: string | null | undefined;
    mockExecuteDagWorkflow.mockImplementationOnce(async () => {
      startCommit = currentRunScope()?.startCommit;
      return undefined;
    });
    await startWorkflow({
      store,
      cwd: repo,
      options: resumeOf(makeRun({ checkout_baseline: stored })),
    });
    expect(startCommit).toBe('c'.repeat(40));
    expect(mockExecuteDagWorkflow).toHaveBeenCalledTimes(1);
    expect(store.recordWorkflowRunCheckoutBaseline).not.toHaveBeenCalled();
  });

  it('fails the run before any node when the baseline cannot be persisted', async () => {
    const store = makeStore({
      recordWorkflowRunCheckoutBaseline: mock(async () => {
        throw new Error('disk full');
      }),
    });
    const result = await startWorkflow({ store, cwd: repo });
    expect(result.success).toBe(false);
    expect(store.failWorkflowRun).toHaveBeenCalledWith(
      'run-123',
      'Checkout baseline could not be recorded: disk full'
    );
    expect(mockExecuteDagWorkflow).not.toHaveBeenCalled();
  });
});

describe('a refused pending start on a real store', () => {
  /** Starts a pre-created row a refusal turns away, after `beforeStart` runs on it. */
  async function refused(beforeStart: (store: IWorkflowStore, runId: string) => Promise<void>) {
    const root = await mkdtemp(join(tmpdir(), 'start-refusal-'));
    try {
      const store = await createFileWorkflowStore({ root });
      const run = await store.createWorkflowRun({
        workflow_name: 'decide',
        user_message: '',
        working_path: '/tmp',
      });
      await beforeStart(store, run.id);
      // A workflow that leaves asks, started with no item: refused before the claim.
      const workflow = makeWorkflow({
        name: 'decide',
        nodes: [
          {
            id: 'decide',
            kind: 'agent',
            source: { kind: 'inline', prompt: 'Decide' },
            output_format: { type: 'object', properties: {} },
          },
        ],
        returns: 'decide',
        result: { asks: 'asks' },
      });
      const result = await startWorkflow({
        deps: makeDeps(store),
        workflow,
        options: { preCreatedRun: run },
      });
      expect(result.success).toBe(false);
      expect(mockExecuteDagWorkflow).not.toHaveBeenCalled();
      return await store.getWorkflowRun(run.id);
    } finally {
      await removeTempTree(root);
    }
  }

  it('cancels its own pending row, recording why as its error', async () => {
    expect(await refused(async () => {})).toMatchObject({
      status: 'cancelled',
      metadata: { error: expect.stringContaining("declares returns.asks 'asks'") },
    });
  });

  // Before the claim this dispatcher does not own the row; cancelling it would stop a
  // run another dispatcher claimed meanwhile and is running.
  it('leaves a row another dispatcher claimed running', async () => {
    expect(
      (
        await refused(async (store, runId) => {
          await store.claimPendingWorkflowRun(runId);
        })
      )?.status
    ).toBe('running');
  });
});

describe('a start that throws after its claim', () => {
  /** Starts a run on a real file store and returns its row as the store holds it after. */
  async function startOnFileStore(
    preCreate: boolean,
    deps: (store: IWorkflowStore) => ReturnType<typeof makeDeps> = makeDeps
  ): Promise<{
    result: Promise<unknown>;
    run: () => Promise<WorkflowRun | null>;
    store: IWorkflowStore;
  }> {
    const root = await mkdtemp(join(tmpdir(), 'start-throws-'));
    roots.push(root);
    const store = await createFileWorkflowStore({ root });
    const preCreatedRun = preCreate
      ? await store.createWorkflowRun({
          workflow_name: 'test-workflow',
          user_message: '',
          working_path: '/tmp',
        })
      : undefined;
    const result = startWorkflow({
      deps: deps(store),
      options: preCreatedRun ? { preCreatedRun } : {},
    });
    await result.catch(() => undefined);
    const run = async () =>
      store.getWorkflowRun(preCreatedRun?.id ?? (await store.listWorkflowRuns()).runs[0]!.id);
    return { result, run, store };
  }
  const roots: string[] = [];
  afterEach(async () => {
    for (const root of roots.splice(0)) await removeTempTree(root);
  });

  const throwAfterClaim = () =>
    spyOn(checkout, 'sampleCheckout').mockRejectedValue(new Error('checkout unreadable'));

  for (const preCreate of [true, false]) {
    it(`fails ${preCreate ? 'a pre-created' : 'a self-created'} run with the error`, async () => {
      const spy = throwAfterClaim();
      try {
        const { result, run } = await startOnFileStore(preCreate);
        await expect(result).rejects.toThrow('checkout unreadable');
        expect(await run()).toMatchObject({
          status: 'failed',
          metadata: { error: 'checkout unreadable' },
        });
      } finally {
        spy.mockRestore();
      }
    });
  }

  // Before its claim this process does not own the row: whoever handed it over still does.
  it('leaves a run that threw before its claim pending', async () => {
    const { result, run, store } = await startOnFileStore(true, files => ({
      ...makeDeps(files),
      loadConfig: mock(async () => {
        throw new Error('config unreadable');
      }),
    }));
    await expect(result).rejects.toThrow('config unreadable');
    const row = await run();
    expect(row?.status).toBe('pending');
    expect((await store.listWorkflowEvents(row!.id)).map(e => e.event_type)).not.toContain(
      'workflow_failed'
    );
  });
});

describe('asks without an item', () => {
  const declaresAsks = makeWorkflow({
    name: 'decide',
    nodes: [
      {
        id: 'decide',
        kind: 'agent',
        source: { kind: 'inline', prompt: 'Decide' },
        output_format: { type: 'object', properties: {} },
      },
    ],
    returns: 'decide',
    result: { asks: 'asks' },
  });

  it('refuses a top-level run with no item before any node runs, naming why', async () => {
    const store = makeStore();
    const platform = makePlatform();
    const result = await startWorkflow({
      store,
      platform,
      workflow: declaresAsks,
      options: { preCreatedRun: makeRun({ status: 'pending', item_id: null }) },
    });
    if (result.success) throw new Error('Expected the run to be refused');
    expect(result.error).toContain("declares returns.asks 'asks', so it runs on an item");
    expect(sentMessages(platform)[0]).toContain('--item <key>');
    expect(store.cancelWorkflowRun).toHaveBeenCalledWith(
      'run-123',
      { cancel_reason: 'precondition_failed', reason: result.error },
      { pendingOnly: true }
    );
    expect(store.claimPendingWorkflowRun).not.toHaveBeenCalled();
    expect(mockExecuteDagWorkflow).not.toHaveBeenCalled();
  });

  it('does not refuse a child run of the same workflow, which carries no item', async () => {
    const store = makeStore();
    await startWorkflow({
      store,
      workflow: declaresAsks,
      options: {
        preCreatedRun: makeRun({ status: 'pending', item_id: null, parent_run_id: 'parent' }),
      },
    });
    expect(store.cancelWorkflowRun).not.toHaveBeenCalled();
    expect(store.claimPendingWorkflowRun).toHaveBeenCalled();
  });
});

describe('result_of inputs without an item', () => {
  const reads = makeWorkflow({ name: 'reads', inputs: { prior: { result_of: 'build' } } });

  it('refuses a pre-created row with no item and no supplied value, naming the input', async () => {
    const store = makeStore();
    const result = await startWorkflow({
      store,
      workflow: reads,
      options: { preCreatedRun: makeRun({ status: 'pending', item_id: null }) },
    });
    if (result.success) throw new Error('Expected the run to be refused');
    expect(result.error).toContain("reads input 'prior' from result_of 'build'");
    expect(store.cancelWorkflowRun).toHaveBeenCalledWith(
      'run-123',
      { cancel_reason: 'precondition_failed', reason: result.error },
      { pendingOnly: true }
    );
    expect(store.claimPendingWorkflowRun).not.toHaveBeenCalled();
  });

  it('starts a pre-created row that carries the value, as a launcher supplies it', async () => {
    const store = makeStore();
    await startWorkflow({
      store,
      workflow: reads,
      options: {
        preCreatedRun: makeRun({
          status: 'pending',
          item_id: null,
          metadata: { inputs: { prior: 'supplied' } },
        }),
      },
    });
    expect(store.cancelWorkflowRun).not.toHaveBeenCalled();
    expect(store.claimPendingWorkflowRun).toHaveBeenCalled();
  });

  it('starts a pre-created row whose value its pack settings supply, as a foreground start does', async () => {
    const store = makeStore();
    await startWorkflow({
      store,
      workflow: makeWorkflow({
        name: 'reads',
        inputs: { prior: { result_of: 'build' } },
        pack: {
          key: 'stages',
          workflow: 'reads',
          source: 'project',
          settings: { prior: { type: 'string', default: 'from-pack' } },
        },
      }),
      options: { preCreatedRun: makeRun({ status: 'pending', item_id: null }) },
    });
    expect(store.cancelWorkflowRun).not.toHaveBeenCalled();
    expect(store.claimPendingWorkflowRun).toHaveBeenCalled();
  });
});

describe('history_of inputs without an item', () => {
  it('refuses a pre-created row with no item and no supplied value, naming the key', async () => {
    const store = makeStore();
    const result = await startWorkflow({
      store,
      workflow: makeWorkflow({ name: 'rounds', inputs: { prior: { history_of: 'check' } } }),
      options: { preCreatedRun: makeRun({ status: 'pending', item_id: null }) },
    });
    if (result.success) throw new Error('Expected the run to be refused');
    expect(result.error).toContain("reads input 'prior' from history_of 'check'");
    expect(store.claimPendingWorkflowRun).not.toHaveBeenCalled();
  });
});

describe('run limit config', () => {
  it('an invalid concurrency number refuses the start with the config problem, not an ownership one', async () => {
    const invalid = new ConcurrencyConfigError(
      '/home/config.yaml',
      'concurrency.runs: Too small: expected number to be >=1',
      'Run admissions'
    );
    const cancelWorkflowRun = mock(async () => ({ cancelled: true }));
    const result = await startWorkflow({
      store: makeStore({
        claimPendingWorkflowRun: mock(async () => {
          throw invalid;
        }),
        cancelWorkflowRun,
      }),
    });
    expect(result).toMatchObject({ success: false, error: invalid.message });
    expect(cancelWorkflowRun).toHaveBeenCalledTimes(1);
    expect(mockExecuteDagWorkflow).not.toHaveBeenCalled();
  });
});

describe('a start the install holds back', () => {
  const hold = {
    id: 'install',
    target: { scope: 'install' as const },
    setBy: 'operator',
    setAt: '2026-11-17T10:00:00.000Z',
    reason: null,
    setId: 'set-1',
    until: null,
  };
  it.each([
    ['hold on the install', 'resource', () => new StartHeldError([hold])],
    ['run limit', 'resource', () => new RunLimitError({ limit: 1, live: 1 })],
    ['run limit', 'claim', () => new RunLimitError({ limit: 1, live: 1 })],
  ] as const)(
    'waits for the %s at its %s instead of being refused',
    async (waitsFor, at, refusal) => {
      let held = true;
      const refuseWhileHeld = <T>(then: T) =>
        mock(async () => {
          if (held) throw refusal();
          return then;
        });
      const cancelWorkflowRun = mock(async () => ({ cancelled: true }));
      const platform = makePlatform();
      const run = makeRun({ codebase_id: 'codebase-1' });
      const started = startWorkflow({
        platform,
        store: makeStore({
          createWorkflowRun: mock(async () => run),
          ...(at === 'resource'
            ? { admitPendingRun: refuseWhileHeld(null) }
            : { claimPendingWorkflowRun: refuseWhileHeld(run) }),
          cancelWorkflowRun,
        }),
        workflow: makeWorkflow(at === 'resource' ? { resource: { name: 'pool' } } : {}),
      });
      for (let tries = 0; !sentMessages(platform).some(m => m.includes(waitsFor)); tries++) {
        if (tries > 100) throw new Error(`the start did not wait for the ${waitsFor}`);
        await Bun.sleep(10);
      }
      held = false;
      await started;
      expect(cancelWorkflowRun).not.toHaveBeenCalled();
      expect(mockExecuteDagWorkflow).toHaveBeenCalledTimes(1);
    }
  );
});

describe('a start waiting for a full resource', () => {
  /**
   * Runs a held start with a controlled wait: each poll's sleep resolves at once and is
   * recorded, and `onPoll(n)` runs before the n-th poll's sleep returns.
   */
  async function waitWith(
    store: Partial<IWorkflowStore>,
    onPoll: (poll: number) => void | Promise<void>,
    platform = makePlatform(),
    runFields: Partial<WorkflowRun> = {},
    workflowFields: Parameters<typeof makeWorkflow>[0] = {}
  ) {
    const sleeps: number[] = [];
    const sleep = spyOn(Bun, 'sleep').mockImplementation(async (ms: number | Date) => {
      sleeps.push(Number(ms));
      await onPoll(sleeps.length);
    });
    const run = makeRun({ codebase_id: 'codebase-1', ...runFields });
    const full = makeStore({ createWorkflowRun: mock(async () => run), ...store });
    try {
      const result = await startWorkflow({
        platform,
        store: full,
        workflow: makeWorkflow({ resource: { name: 'pool' }, ...workflowFields }),
      });
      return { result, sleeps, run, store: full };
    } finally {
      sleep.mockRestore();
    }
  }

  it('asks admission again at the next one-second poll after the slot frees, never failing the run', async () => {
    let full = true;
    const admitPendingRun = mock(async () =>
      full ? { kind: 'run' as const, id: 'holder', holds: 'slot' as const } : null
    );
    const pendingRunSlotFull = mock(async () => full);
    const { sleeps, run, store } = await waitWith({ admitPendingRun, pendingRunSlotFull }, poll => {
      // Polls 1 and 2 find the slot full; it frees just after poll 2's read.
      if (poll === 2) full = false;
    });
    expect(sleeps).toEqual([1000, 1000]);
    // Try 1 admits and is held; poll 1 reads full and skips admission; poll 2 admits.
    expect(admitPendingRun).toHaveBeenCalledTimes(2);
    expect(pendingRunSlotFull).toHaveBeenCalledTimes(2);
    expect(pendingRunSlotFull).toHaveBeenCalledWith({
      resource: 'pool',
      runId: run.id,
    });
    // Waiting never ends the run: nothing writes a terminal status while it waits.
    expect(store.failWorkflowRun).not.toHaveBeenCalled();
    expect(store.cancelWorkflowRun).not.toHaveBeenCalled();
    expect(mockExecuteDagWorkflow).toHaveBeenCalledTimes(1);
  });

  it('waits for a held checkout, naming the run that holds it', async () => {
    let held = true;
    const platform = makePlatform();
    const { store } = await waitWith(
      {
        admitPendingRun: mock(async () =>
          held ? { kind: 'run' as const, id: 'checkout-holder', holds: 'checkout' as const } : null
        ),
      },
      () => {
        held = false;
      },
      platform
    );
    expect(mockExecuteDagWorkflow).toHaveBeenCalledTimes(1);
    expect(sentMessages(platform)).toContainEqual(
      expect.stringMatching(/checkout.*checkout-holder/)
    );
    expect(store.cancelWorkflowRun).not.toHaveBeenCalled();
  });

  it('records that it waits for the items limit, with the number, and tells admission it observes', async () => {
    const itemsLimit = { limit: 2, inWork: 2 };
    let full = true;
    const admitPendingRun = mock(async () => {
      if (full) throw new ItemsLimitError(itemsLimit, 'pool');
      return null;
    });
    const updateWorkflowRunMetadataIfPending = mock(async () => undefined);
    await waitWith(
      { admitPendingRun, updateWorkflowRunMetadataIfPending },
      () => {
        full = false;
      },
      makePlatform(),
      {},
      { observes: true }
    );
    expect(updateWorkflowRunMetadataIfPending).toHaveBeenCalledWith(expect.anything(), {
      start_wait: { kind: 'items_limit', itemsLimit, since: expect.any(String) },
    });
    expect(admitPendingRun).toHaveBeenCalledWith(
      expect.objectContaining({
        launch: expect.objectContaining({
          run: expect.objectContaining({
            metadata: expect.objectContaining({ observes_item: true }),
          }),
        }),
      })
    );
    expect(mockExecuteDagWorkflow).toHaveBeenCalledTimes(1);
  });

  it('refuses the start when the full-slot read fails, as admission failing does', async () => {
    const invalid = new ConcurrencyConfigError(
      '/home/config.yaml',
      'bad capacity',
      'Resource admissions'
    );
    const { result, store } = await waitWith(
      {
        admitPendingRun: mock(async () => ({
          kind: 'run' as const,
          id: 'holder',
          holds: 'slot' as const,
        })),
        pendingRunSlotFull: mock(async () => {
          throw invalid;
        }),
        getWorkflowRunStatus: mock(async () => 'pending' as const),
        cancelWorkflowRun: mock(async () => ({ cancelled: true })),
      },
      () => undefined
    );
    expect(result).toMatchObject({
      success: false,
      error: expect.stringContaining('bad capacity'),
    });
    expect(store.cancelWorkflowRun).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ cancel_reason: 'precondition_failed' }),
      { pendingOnly: true }
    );
    expect(mockExecuteDagWorkflow).not.toHaveBeenCalled();
  });

  it('leaves the start unresolved, naming both failures, when admission and the status read fail', async () => {
    const platform = makePlatform();
    const { result, run, store } = await waitWith(
      {
        admitPendingRun: mock(async () => {
          throw new Error('admission connection lost');
        }),
        getWorkflowRunStatus: mock(async () => {
          throw new Error('status read connection lost');
        }),
      },
      () => undefined,
      platform
    );
    expect(result).toMatchObject({ success: false, workflowRunId: run.id });
    const error = result?.success === false ? result.error : '';
    for (const part of ['admission connection lost', 'status read connection lost', 'pool', run.id])
      expect(error).toContain(part);
    expect(sentMessages(platform)).toContainEqual(expect.stringContaining(run.id));
    // Admission may have committed: nothing is written.
    expect(store.cancelWorkflowRun).not.toHaveBeenCalled();
    expect(store.failWorkflowRun).not.toHaveBeenCalled();
    expect(mockExecuteDagWorkflow).not.toHaveBeenCalled();
  });

  it('ends quietly when admission fails after the run was cancelled', async () => {
    const { result, store } = await waitWith(
      {
        admitPendingRun: mock(async () => {
          throw new Error('admission connection lost');
        }),
        getWorkflowRunStatus: mock(async () => 'cancelled' as const),
      },
      () => undefined
    );
    expect(result).toMatchObject({
      success: false,
      error: expect.stringContaining('Run stopped while waiting'),
    });
    expect(store.cancelWorkflowRun).not.toHaveBeenCalled();
  });

  const subRun = { parent_run_id: 'parent-run' };
  it.each([
    [
      'the ancestry read',
      { getRunAncestry: mock(async () => Promise.reject(new Error('ancestry read failed'))) },
      'ancestry read failed',
    ],
    [
      "an ancestor's request read",
      {
        getRunAncestry: mock(async () => [makeRun({ id: 'parent-run' })]),
        getResourceStartRequest: mock(async () => Promise.reject(new Error('request read failed'))),
      },
      'request read failed',
    ],
  ])('refuses a sub-run start when %s fails', async (_, reads, reason) => {
    const admitPendingRun = mock(async () => null);
    const { result, run, store } = await waitWith(
      { ...reads, admitPendingRun, cancelWorkflowRun: mock(async () => ({ cancelled: true })) },
      () => undefined,
      makePlatform(),
      subRun
    );
    expect(admitPendingRun).not.toHaveBeenCalled();
    expect(store.cancelWorkflowRun).toHaveBeenCalledWith(
      run.id,
      expect.objectContaining({ cancel_reason: 'precondition_failed' }),
      { pendingOnly: true }
    );
    const error = result?.success === false ? result.error : '';
    expect(error).toContain(run.id);
    expect(error).toContain(reason);
    expect(mockExecuteDagWorkflow).not.toHaveBeenCalled();
  });
});

describe('a start on a held checkout', () => {
  type Status = 'pending' | 'running' | 'completed' | 'cancelled';
  /**
   * Starts a run whose claim finds `holders[n]` in its checkout on the n-th claim and is
   * admitted once they run out. `status(id, poll)` is what each run's status read returns
   * before the poll's sleep; `onPoll(n)` runs as the n-th poll sleeps.
   */
  async function startHeld(input: {
    holders: { id: string }[];
    status?: (id: string) => Status;
    /** The status a holder's record reads with when the wait describes it. */
    holderRecord?: 'running' | 'paused';
    onPoll?: (poll: number) => void;
    platform?: IWorkflowPlatform;
  }) {
    const run = makeRun({ id: 'starting-run' });
    const holders = [...input.holders];
    const claimPendingWorkflowRun = mock(async (id: string) => {
      const holder = holders.shift();
      if (holder) throw new CheckoutHeldError(id, holder.id, '/tmp');
      // A run that left pending, an operator's cancel, is not claimed.
      if ((input.status?.(id) ?? 'pending') !== 'pending') return null;
      return { ...run, status: 'running' as const, checkoutShared: false };
    });
    const sleeps: number[] = [];
    const sleep = spyOn(Bun, 'sleep').mockImplementation(async () => {
      sleeps.push(sleeps.length + 1);
      input.onPoll?.(sleeps.length);
    });
    const store = makeStore({
      createWorkflowRun: mock(async () => run),
      claimPendingWorkflowRun,
      getWorkflowRun: mock(async (id: string) =>
        id === run.id
          ? run
          : makeRun({ id, workflow_name: 'holding', status: input.holderRecord ?? 'running' })
      ),
      getWorkflowRunStatus: mock(async (id: string) => input.status?.(id) ?? 'pending'),
      cancelWorkflowRun: mock(async () => ({ cancelled: true })),
    });
    const platform = input.platform ?? makePlatform();
    try {
      const result = await startWorkflow({ store, platform });
      return { result, store, claimPendingWorkflowRun, sleeps, messages: sentMessages(platform) };
    } finally {
      sleep.mockRestore();
    }
  }

  it('waits, says for which run and how to stop, records it, and claims again only once the holder ends', async () => {
    let holder: Status = 'running';
    const { store, claimPendingWorkflowRun, sleeps, messages } = await startHeld({
      holders: [{ id: 'holder-run' }],
      status: id => (id === 'holder-run' ? holder : 'pending'),
      onPoll: poll => {
        if (poll === 3) holder = 'completed';
      },
      platform: makeCliPlatform(),
    });
    expect(mockExecuteDagWorkflow).toHaveBeenCalledTimes(1);
    // Two polls read a live holder and ask the claim nothing; the third finds it ended.
    expect(sleeps).toHaveLength(3);
    expect(claimPendingWorkflowRun).toHaveBeenCalledTimes(2);
    expect(messages[0]).toContain("held by run holder-run of workflow 'holding'");
    expect(messages[0]).toContain('archon workflow cancel --run starting-run');
    expect(store.updateWorkflowRunMetadataIfPending).toHaveBeenCalledWith('starting-run', {
      start_wait: { kind: 'checkout', heldBy: 'holder-run', since: expect.any(String) },
    });
    expect(store.cancelWorkflowRun).not.toHaveBeenCalled();
  });

  it('a paused holder: the wait says how to answer it', async () => {
    let holder: Status = 'running';
    const { messages } = await startHeld({
      holders: [{ id: 'holder-run' }],
      holderRecord: 'paused',
      status: id => (id === 'holder-run' ? holder : 'pending'),
      onPoll: () => {
        holder = 'completed';
      },
    });
    expect(mockExecuteDagWorkflow).toHaveBeenCalledTimes(1);
    expect(messages[0]).toStartWith(
      "⏳ Waiting for this checkout, held by run holder-run of workflow 'holding'"
    );
    expect(messages[0]).toContain('That run is paused; to let it continue:');
    expect(messages[0]).toContain('archon workflow get holder-run');
  });

  it('says so again when another run takes the checkout while it waits', async () => {
    let first: Status = 'running';
    const { messages, store } = await startHeld({
      holders: [{ id: 'first-holder' }, { id: 'second-holder' }],
      status: id =>
        id === 'first-holder' ? first : id === 'second-holder' ? 'completed' : 'pending',
      onPoll: () => {
        first = 'completed';
      },
    });
    expect(messages.filter(message => message.startsWith('⏳'))).toEqual([
      expect.stringContaining('first-holder'),
      expect.stringContaining('second-holder'),
    ]);
    expect(store.updateWorkflowRunMetadataIfPending).toHaveBeenCalledTimes(2);
  });

  // The read is a shortcut past the locked claim, so a failed one hands the decision to the claim.
  it('a failed status read sends the start to the claim, which decides it', async () => {
    let failNextRead = false;
    const { store, claimPendingWorkflowRun, sleeps } = await startHeld({
      holders: [{ id: 'holder-run' }],
      status: id => {
        if (failNextRead) {
          failNextRead = false;
          throw new Error('status read failed');
        }
        return id === 'holder-run' ? 'running' : 'pending';
      },
      onPoll: () => {
        failNextRead = true;
      },
    });
    expect(sleeps).toHaveLength(1);
    expect(claimPendingWorkflowRun).toHaveBeenCalledTimes(2);
    expect(mockExecuteDagWorkflow).toHaveBeenCalledTimes(1);
    expect(store.cancelWorkflowRun).not.toHaveBeenCalled();
    expect(store.failWorkflowRun).not.toHaveBeenCalled();
    expect(
      (mockLogFn.mock.calls as unknown[][]).some(
        call => call[1] === 'workflow.checkout_hold_read_failed'
      )
    ).toBe(true);
  });

  it('a waiting start that is cancelled ends without running', async () => {
    let own: Status = 'pending';
    const { result } = await startHeld({
      holders: [{ id: 'holder-run' }],
      status: id => (id === 'holder-run' ? 'running' : own),
      onPoll: poll => {
        if (poll === 2) own = 'cancelled';
      },
    });
    // The claim the cancel sends it back to finds the run no longer pending.
    expect(result.success).toBe(false);
    expect(mockExecuteDagWorkflow).not.toHaveBeenCalled();
  });
});
