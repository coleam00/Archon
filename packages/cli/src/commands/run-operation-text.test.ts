import { expect, test } from 'bun:test';
import type { RunCancelRefusal } from '@archon/core/operations/run-operations';
import { QUEUED_START } from '../test-support/queued-start-fixture';
import { type QueuedStart, queuedStartLines } from './queued-start-text';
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

const newRunId = QUEUED_START.request.id;

/** What a restart and a start that admission queued print, over the start as it reads now. */
async function queuedTexts({ request, slot }: QueuedStart): Promise<string[]> {
  const store = operationTextStore({
    getResourceStartRequest: async () => request,
    listResourceSlots: async () => (slot === null ? [] : [slot]),
  });
  const start = {
    receiptId: 'receipt',
    outcome: 'matched' as const,
    bindings: [
      {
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
      },
    ],
  };
  const common = { workflowName: 'plan', receiptId: 'receipt', start };
  return [
    await RUN_OPERATION_TEXT.runRestart.text(
      { runs: [{ ...common, runId: 'stopped', newRunId }] },
      store
    ),
    await RUN_OPERATION_TEXT.runStart.text({ ...common, status: 'queued', runId: newRunId }, store),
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

test('a queued start that a drain took meanwhile is no longer called queued', async () => {
  for (const text of await queuedTexts({
    ...QUEUED_START,
    request: { ...QUEUED_START.request, status: 'admitted' },
  })) {
    expect(text).not.toContain('is queued');
    expect(text).toEndWith(`Inspect it: archon workflow get ${newRunId}`);
  }
});

test('a queued start says what it queued behind only while no holder of its slot is that', () => {
  const free = { ...QUEUED_START.slot, holders: [] };
  const text = (request: Partial<QueuedStart['request']>, slot: QueuedStart['slot'] = free) =>
    queuedStartLines({ request: { ...QUEUED_START.request, ...request }, slot }).join('\n');
  // A checkout, item or run-limit blocker holds no slot here, so it is not called a holder.
  expect(text({})).toContain('It queued behind run holder, which is running.');
  expect(text({})).not.toContain('held by');
  expect(text({}, { ...QUEUED_START.slot, limit: 2 })).toContain('It queued behind run holder');
  expect(text({}, null)).toContain('It queued behind run holder, which is running.');
  expect(text({ blocker: { kind: 'request', id: 'ahead' }, blockerRunStatus: null })).toContain(
    'It queued behind queued start ahead.'
  );
  expect(text({}, QUEUED_START.slot)).not.toContain('It queued behind');
  const ended = text({ blockerRunStatus: 'completed' });
  expect(ended).not.toContain('holder');
  expect(ended).toContain('the next drain of host host decides it again');
});
