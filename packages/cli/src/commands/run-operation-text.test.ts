import { expect, test } from 'bun:test';
import type { RunCancelRefusal } from '@archon/core/operations/run-operations';
import { RUN_OPERATION_TEXT } from './run-operation-text';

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

test('a cooperative cancel warns of the sub-runs it could not cancel, as a stop does', async () => {
  const store = {} as Parameters<typeof RUN_OPERATION_TEXT.runCancel.text>[1];
  const text = await RUN_OPERATION_TEXT.runCancel.text(
    {
      runs: [
        {
          runId: 'run-1',
          workflowName: 'w',
          stop: 'cooperative',
          cleanupWarnings: [],
          cascadeFailures: 2,
        },
      ],
    },
    store
  );
  expect(text).toContain('2 sub-run(s) could not be cancelled and may still be running');
});

test('a recorded start or restart that does not read back says why, not that it waits', async () => {
  const store = {} as Parameters<typeof RUN_OPERATION_TEXT.runStart.text>[1];
  const start = {
    receiptId: 'r-1',
    outcome: 'matched' as const,
    bindings: [],
    unread: 'its binding is no JSON',
  };
  const recorded = { receiptId: 'r-1', workflowName: 'w', start };
  const texts = [
    await RUN_OPERATION_TEXT.runStart.text({ ...recorded, status: 'pending', runId: null }, store),
    await RUN_OPERATION_TEXT.runRestart.text(
      { runs: [{ ...recorded, runId: 'run-1', newRunId: null }] },
      store
    ),
  ];
  for (const text of texts) {
    expect(text).toContain('where it stands could not be read: its binding is no JSON.');
    expect(text).not.toContain('waits for its host');
  }
});
