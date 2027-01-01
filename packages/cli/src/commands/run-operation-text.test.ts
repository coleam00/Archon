import { expect, test } from 'bun:test';
import { hostname } from 'node:os';
import { mockWorkflowRun } from '@archon/core/test/mocks/workflow-run';
import type { WorkflowRun } from '@archon/workflows/schemas/workflow-run';
import type { RunAbandoned, RunCancelRefusal } from '@archon/core/operations/run-operations';
import { reportOpenRestart } from '@archon/workflows/schemas/start-acceptance';
import { QUEUED_START } from '../test-support/queued-start-fixture';
import type { QueuedStart } from '@archon/core/workflows/waiting-start-read';
import { queuedStartJson, queuedStartLines } from './queued-start-text';
import { RUN_OPERATION_TEXT } from './run-operation-text';
import { operationTextStore } from '../test-support/operation-text-store';

const cancelRefusalText = (refusal: RunCancelRefusal): string => {
  const render = RUN_OPERATION_TEXT.runCancel.refusal;
  if (!render) throw new Error('run_cancel has no refusal text');
  return render(refusal);
};

const abandonLine = (runId: string): string =>
  `abandon run ${runId}: archon workflow abandon --run ${runId}`;

test('a refused cancel prints the abandon command exactly when the engine names abandon next', () => {
  expect(
    cancelRefusalText({ code: 'no_owner_answered', message: 'm', runId: 'run-1', next: 'abandon' })
  ).toContain(abandonLine('run-1'));
  expect(cancelRefusalText({ code: 'not_stopped', message: 'm', runId: 'run-1' })).not.toContain(
    'abandon'
  );
});

test('a partial cancel prints the abandon command for each refused run whose next is abandon', () => {
  const text = cancelRefusalText({
    code: 'some_refused',
    message: 'm',
    cancelled: [],
    refused: [
      {
        runId: 'run-1',
        refusal: { code: 'not_stopped', message: 'm', runId: 'run-1', next: 'abandon' },
      },
      { runId: 'run-2', refusal: { code: 'not_stopped', message: 'm', runId: 'run-2' } },
    ],
  });
  expect(text).toContain(abandonLine('run-1'));
  expect(text).not.toContain('run-2');
});

test('a stopping cancel warns of the sub-runs it could not cancel, as a stop does', async () => {
  const store = {} as Parameters<typeof RUN_OPERATION_TEXT.runCancel.text>[1];
  const text = await RUN_OPERATION_TEXT.runCancel.text(
    {
      runs: [
        {
          runId: 'run-1',
          workflowName: 'w',
          stop: 'stopping',
          cleanupWarnings: [],
          cascadeFailures: 2,
        },
      ],
    },
    store
  );
  expect(text).toContain('2 sub-run(s) could not be cancelled and may still be running');
});

test('an abandon names the restart it leaves in place of the offer of one', async () => {
  const text = (left: Pick<RunAbandoned, 'openRestart' | 'restartCommand'>) =>
    RUN_OPERATION_TEXT.runAbandon.text(
      {
        runs: [
          {
            runId: 'run-1',
            workflowName: 'w',
            cancelled: true,
            owner: { outcome: 'stopped', pid: 1 },
            releasedWorktrees: [],
            cleanupWarnings: [],
            ...left,
          },
        ],
      },
      operationTextStore({})
    );
  const restart = 'archon workflow restart --run run-1';
  const none = await text({ restartCommand: restart });
  const offer = `Start it again from its record, without its completed nodes, with: ${restart}`;
  expect(none).toEndWith(`Abandoned workflow run: run-1\nWorkflow: w\n${offer}`);

  const receiptId = 'receipt-1';
  for (const [open, lines] of [
    [
      { startId: 'run-2', receiptId, status: 'pending', runId: null },
      [
        'Its restart is recorded as start run-2 and waits for its host to prepare it. Abandoning this run does not stop it.',
        'Inspect it: archon start inspect run-2',
        'Withdraw it: archon start withdraw --start run-2',
      ],
    ],
    [
      { startId: 'run-2', receiptId, status: 'queued', runId: 'run-2' },
      [
        'Its restart is queued as run-2. Abandoning this run does not stop it.',
        'Inspect it: archon workflow get run-2',
        'Withdraw it: archon start withdraw --start run-2',
      ],
    ],
    [
      { startId: 'run-2', receiptId, status: 'admitted', runId: 'run-2' },
      [
        'Its restart is running as run-2. Abandoning this run does not stop it.',
        'Inspect it: archon workflow get run-2',
      ],
    ],
  ] as const)
    expect(await text({ openRestart: reportOpenRestart(open) })).toBe(
      none.replace(offer, lines.join('\n'))
    );
});

const newRunId = QUEUED_START.request.id;

/** What a restart and a start that admission queued print, over the start as it reads now. */
async function queuedTexts(
  { request, slot, holds, runHolds }: QueuedStart,
  alreadyRequested = false
): Promise<string[]> {
  const store = operationTextStore({
    getResourceStartRequest: async () => request,
    listResourceSlots: async () => (slot === null ? [] : [slot]),
    listHolds: async () => ({ holds: [...holds, ...runHolds], allows: [] }),
    listHeldStarts: async () => [
      {
        kind: 'queued',
        holds: [...holds],
        startId: request.id,
        requestId: request.id,
        hostId: request.hostId,
        resource: request.resource,
        workflow: 'plan',
        queuedAt: '2026-12-22T10:00:00.000Z',
      },
    ],
  });
  const start = {
    receiptId: 'receipt',
    outcome: 'matched' as const,
    bindings: [
      {
        startId: newRunId,
        bindingId: 'b',
        hostId: 'host',
        workflow: 'plan',
        status: 'complete' as const,
        error: null,
        retryable: false,
        refusal: null,
        disposition: {
          status: 'queued' as const,
          requestId: newRunId,
          blocker: { kind: 'run' as const, id: 'holder' },
        },
        withdrawn: false,
        replacedBy: null,
      },
    ],
  };
  const common = {
    workflowName: 'plan',
    startId: newRunId,
    receiptId: 'receipt',
    status: 'queued' as const,
    start,
  };
  return [
    await RUN_OPERATION_TEXT.runRestart.text(
      { runs: [{ ...common, runId: 'stopped', newRunId, alreadyRequested }] },
      store
    ),
    await RUN_OPERATION_TEXT.runStart.text({ ...common, runId: newRunId }, store),
  ];
}

test('a queued restart or start names what holds its slot and a command that answers now', async () => {
  const [restart = '', start = ''] = await queuedTexts(QUEUED_START);
  expect(restart).toContain('Restart of workflow run stopped');
  for (const text of [restart, start]) {
    expect(text).toContain("resource 'plan-slot': 1 of 1 held by\n  run holder (plan)");
    // `workflow get` prints these same lines for the start.
    expect(text).toContain(queuedStartLines(QUEUED_START).join('\n'));
    expect(text).toEndWith(`Inspect it: archon workflow get ${newRunId}`);
    expect(text).not.toContain('workflow logs');
  }
});

test('a repeated restart starts nothing and names the first, with commands that work where it stands', async () => {
  const [queued = ''] = await queuedTexts(QUEUED_START, true);
  expect(queued).toStartWith(
    `Nothing was started: workflow run stopped is already being restarted as ${newRunId}, which is queued.`
  );
  expect(queued).toContain(`Withdraw this start: archon start withdraw --start ${newRunId}`);
  expect(queued).toEndWith(`Inspect it: archon workflow get ${newRunId}`);

  const text = (status: 'admitted' | 'pending', id: string | null) =>
    RUN_OPERATION_TEXT.runRestart.text(
      {
        runs: [
          {
            runId: 'stopped',
            workflowName: 'plan',
            startId: null,
            receiptId: 'receipt',
            status,
            newRunId: id,
            start: { receiptId: 'receipt', outcome: 'matched', bindings: [] },
            alreadyRequested: true,
          },
        ],
      },
      operationTextStore({})
    );
  expect(await text('admitted', newRunId)).toBe(
    [
      `Nothing was started: workflow run stopped is already being restarted as ${newRunId}, which has not ended.`,
      'Workflow: plan',
      `Inspect it: archon workflow get ${newRunId}`,
      `Follow it: archon workflow logs ${newRunId} --follow`,
    ].join('\n')
  );
  expect(await text('pending', null)).toBe(
    [
      'Nothing was started: workflow run stopped is already being restarted, as the start of receipt receipt, which waits for its host to prepare it.',
      'Workflow: plan',
      'Inspect it: archon start inspect receipt',
      'Withdraw it: archon start withdraw --start receipt',
    ].join('\n')
  );
});

test('a queued start that a drain took meanwhile is no longer called queued', async () => {
  for (const text of await queuedTexts({
    ...QUEUED_START,
    request: { ...QUEUED_START.request, status: 'admitted' },
  })) {
    expect(text).not.toContain('is queued');
    expect(text).toEndWith(`Inspect it: archon workflow get ${newRunId}`);
  }
});

test('a queued start a hold keeps names the hold and its withdrawal, with its slot free or full', async () => {
  const hold = {
    id: 'install',
    target: { scope: 'install' as const },
    setBy: 'cli',
    setAt: '2026-12-22T10:00:00.000Z',
    reason: 'maintenance',
    setId: 'set-1',
    until: null,
  };
  const request = { ...QUEUED_START.request, blockerRunStatus: 'completed' as const };
  const free = { ...QUEUED_START.slot, holders: [] };
  for (const slot of [free, QUEUED_START.slot])
    for (const text of await queuedTexts({
      request,
      slot,
      holds: [hold],
      runHolds: [],
      usageLimit: null,
    })) {
      expect(text).toContain(
        'Held by the hold on the install (set by cli at 2026-12-22T10:00:00.000Z: maintenance). ' +
          'Withdraw only this hold with: archon hold withdraw --install --set-id set-1'
      );
      expect(text.includes('1 of 1 held by')).toBe(slot !== free);
    }
  expect(queuedStartJson({ ...QUEUED_START, holds: [hold] }).holds).toEqual([hold]);
});

test('a queued start says what it queued behind only while no holder of its slot is that', () => {
  const free = { ...QUEUED_START.slot, holders: [] };
  const text = (request: Partial<QueuedStart['request']>, slot: QueuedStart['slot'] = free) =>
    queuedStartLines({
      request: { ...QUEUED_START.request, ...request },
      slot,
      holds: [],
      runHolds: [],
      usageLimit: null,
    }).join('\n');
  // A checkout, item or run-limit blocker holds no slot here, so it is not called a holder.
  expect(text({})).toContain('It queued behind run holder, which is running.');
  expect(text({})).not.toContain('held by');
  expect(text({}, { ...QUEUED_START.slot, limit: 2 })).toContain('It queued behind run holder');
  expect(text({}, null)).toContain('It queued behind run holder, which is running.');
  expect(text({ blocker: { kind: 'request', id: 'ahead' }, blockerRunStatus: null })).toContain(
    'It queued behind queued start ahead.'
  );
  expect(text({}, QUEUED_START.slot)).not.toContain('It queued behind');
});

test('a queued start names the usage limit that holds it', () => {
  const resetAt = '2026-12-22T12:00:00.000Z';
  const usageLimit = { provider: 'claude', resetAt, runId: 'limited' };
  expect(queuedStartLines({ ...QUEUED_START, usageLimit })).toContain(
    `Held by the usage limit of claude, which resets ${resetAt}. Run limited waits for it too.`
  );
});

test('a start queued behind an ended run names the run hold that keeps what the run occupied', async () => {
  const runHold = {
    id: 'run-hold',
    target: { scope: 'run' as const, runId: 'holder' },
    setBy: 'engine',
    setAt: '2026-12-22T10:00:00.000Z',
    reason: 'pid 7 was left running',
    setId: 'set-1',
    until: null,
  };
  const other = { ...runHold, id: 'other', target: { scope: 'run' as const, runId: 'elsewhere' } };
  const queued = {
    request: { ...QUEUED_START.request, blockerRunStatus: 'failed' as const },
    slot: { ...QUEUED_START.slot, holders: [] },
    holds: [],
    runHolds: [runHold, other],
    usageLimit: null,
  };
  for (const text of await queuedTexts(queued)) {
    expect(text).toContain('It queued behind run holder, which is failed.');
    expect(text).toContain('pid 7 was left running');
    expect(text).toContain('archon hold withdraw --run holder --set-id set-1');
    expect(text).not.toContain('elsewhere');
  }
  expect(queuedStartJson({ ...queued, runHolds: [runHold] }).run_holds).toEqual([runHold]);
});

test('a resume names each sub-run on another host it waits for, and what to do about a quiet one', async () => {
  const old = new Date(Date.now() - 60 * 60_000);
  const subRun = (id: string, host: string, seen: Date): WorkflowRun => ({
    ...mockWorkflowRun,
    id,
    status: 'running',
    parent_run_id: 'parent',
    started_at: old,
    last_activity_at: old,
    owner_seen_at: seen,
    metadata: { execution_owner: { host, pid: 7 } },
  });
  const children = [
    subRun('quiet', 'other-host', old),
    subRun('healthy', 'third-host', new Date()),
    subRun('here', hostname(), old),
  ];
  const text = await RUN_OPERATION_TEXT.runResume.text(
    { runs: [{ runId: 'parent', workflowName: 'list', from: 'paused' }] },
    operationTextStore({
      // The resume cleared the wait the parent was paused on.
      getWorkflowRun: async id =>
        id === 'parent' ? { ...mockWorkflowRun, id, parent_run_id: null, status: 'running' } : null,
      findChildRuns: async id => (id === 'parent' ? children : []),
    })
  );
  expect(text).toContain('Resuming workflow run: parent');
  expect(text).toContain('on other-host: archon workflow resume --run quiet');
  expect(text).toContain(
    'archon workflow abandon --run quiet, then archon workflow resume --run parent'
  );
  // A healthy one is a fact with its host, and one of this machine is not said at all.
  expect(text).toContain('third-host');
  expect(text).not.toContain('--run healthy');
  expect(text).not.toContain('here  ');
});
