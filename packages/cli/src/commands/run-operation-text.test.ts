import { expect, test } from 'bun:test';
import type { RunCancelRefusal } from '@archon/core/operations/run-operations';
import { RUN_OPERATION_TEXT } from './run-operation-text';

const cancelRefusalText = (refusal: RunCancelRefusal): string => {
  const render = RUN_OPERATION_TEXT.run_cancel.refusal;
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
