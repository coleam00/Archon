import { expect, test } from 'bun:test';
import type { AttentionStart } from '@archon/core/operations/attention-operations';
import { TRIGGER_OPERATION_TEXT } from './trigger-operation-text';

const store = { getWorkflowRun: async () => null };

type Binding = AttentionStart['bindings'][number];
function binding(bindingId: string, fields: Partial<Binding> & Pick<Binding, 'status'>): Binding {
  return {
    bindingId,
    hostId: 'install',
    workflow: 'stage-b',
    error: null,
    retryable: false,
    ...fields,
  };
}

const bindings: Binding[] = [
  binding('admitted', { status: 'complete' }),
  binding('waits', { status: 'pending' }),
  binding('hostless', { status: 'pending', hostId: null }),
  binding('busy', { status: 'preparing' }),
  binding('broke', { status: 'failed', error: 'the checkout is gone' }),
  binding('refused', { status: 'rejected', error: 'the resource is held', retryable: true }),
  binding('final', { status: 'rejected', error: 'the inputs do not match' }),
  binding('nothing', { status: 'unmatched', workflow: null }),
];

test('a receipt retry words each binding where its receipt says it stands, and complete as admitted, not ran', async () => {
  const text = await TRIGGER_OPERATION_TEXT.triggerRetry.text(
    {
      receiptId: 'r2',
      retries: 'r1',
      bindingId: 'refused',
      replay: false,
      bindingRevision: null,
      snapshot: false,
      start: { receiptId: 'r2', outcome: 'matched', bindings },
    },
    store
  );
  const lines = text.split('\n').filter(line => line.startsWith('The start of'));
  expect(lines).toEqual([
    'The start of stage-b (binding admitted) was prepared and admitted to run; it has not necessarily run yet, and its run may still be queued.',
    "The start of stage-b (binding waits) waits for host 'install' to prepare it on its next drain.",
    'The start of stage-b (binding hostless) waits to be prepared, but its binding names no host.',
    'The start of stage-b (binding busy) is being prepared.',
    "The start of stage-b (binding broke) failed in preparation: the checkout is gone. Its host's next drain prepares it again.",
    'The start of stage-b (binding refused) was refused: the resource is held; once its cause is fixed: archon trigger retry --receipt r2 --binding refused.',
    'The start of stage-b (binding final) was refused: the inputs do not match.',
    'The start of its workflow (binding nothing) was not started: no binding matched.',
  ]);
});

test('a hand-off retry words an admitted start the same way, under its file', async () => {
  const text = await TRIGGER_OPERATION_TEXT.triggerRetry.text(
    {
      ref: 'stopped:run-1',
      runId: 'run-1',
      files: [
        {
          file: 'build-after-plan.yaml',
          status: 'handed_on',
          starts: [
            {
              receiptId: 'r3',
              outcome: 'matched',
              bindings: [binding('build-after-plan', { status: 'complete' })],
            },
          ],
        },
      ],
    },
    store
  );
  expect(text).toContain(
    '    The start of stage-b (binding build-after-plan) was prepared and admitted to run; it has not necessarily run yet, and its run may still be queued.'
  );
  expect(text).not.toContain('is complete');
});
