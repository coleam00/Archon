import { expect, test } from 'bun:test';
import type { AttentionStart } from '@archon/core/operations/attention-operations';
import { START_OPERATION_TEXT } from './start-operation-text';
import { TRIGGER_OPERATION_TEXT } from './trigger-operation-text';
import { operationTextStore } from '../test-support/operation-text-store';

const store = operationTextStore();

type Binding = AttentionStart['bindings'][number];
function binding(bindingId: string, fields: Partial<Binding> & Pick<Binding, 'status'>): Binding {
  return {
    startId: `start-${bindingId}`,
    bindingId,
    hostId: 'install',
    workflow: 'stage-b',
    error: null,
    retry: null,
    retryable: false,
    refusal: null,
    disposition: null,
    withdrawn: false,
    replacedBy: null,
    ...fields,
  };
}

const bindings: Binding[] = [
  binding('admitted', {
    status: 'complete',
    disposition: { status: 'admitted', requestId: 'run-2', runId: 'run-2' },
  }),
  binding('queued', {
    status: 'complete',
    disposition: { status: 'queued', requestId: 'req-3', blocker: { kind: 'run', id: 'run-1' } },
  }),
  binding('skipped', {
    status: 'complete',
    disposition: { status: 'skipped', requestId: 'req-4', blocker: { kind: 'run', id: 'run-1' } },
  }),
  binding('withdrawn', { status: 'complete', withdrawn: true }),
  binding('unread', { status: 'complete' }),
  binding('waits', { status: 'pending' }),
  binding('hostless', { status: 'pending', hostId: null }),
  binding('busy', { status: 'preparing' }),
  binding('broke', { status: 'failed', error: 'the checkout is gone' }),
  binding('refused', { status: 'rejected', error: 'the resource is held', retryable: true }),
  binding('final', { status: 'rejected', error: 'the inputs do not match' }),
  binding('nothing', { status: 'unmatched', workflow: null }),
];

test('a retry words each binding where its receipt says it stands, a prepared one by what admission decided', async () => {
  const text = await START_OPERATION_TEXT.startRetry.text(
    {
      startId: 'start-2',
      receiptId: 'r2',
      retries: 'r1',
      retriesStartId: 'start-1',
      bindingId: 'refused',
      replay: false,
      granted: true,
      bindingRevision: null,
      snapshot: false,
      start: { receiptId: 'r2', outcome: 'matched', bindings },
    },
    store
  );
  expect(text.split('\n')[0]).toBe(
    'Retried start start-1 as start start-2, granted one more start past its start limit.'
  );
  const lines = text.split('\n').filter(line => line.startsWith('The start of'));
  expect(lines).toEqual([
    'The start of stage-b (binding admitted) was admitted as run run-2, which has not necessarily started yet; archon workflow get run-2 shows it.',
    'The start of stage-b (binding queued) is queued behind run run-1; archon start inspect req-3 shows it.',
    'The start of stage-b (binding skipped) was skipped: its resource was full, behind run run-1, and its binding skips rather than queues, so it will not run. Once the resource is free, start its workflow by hand with the inputs archon start inspect start-skipped shows, or, if a trigger file made the start, fire that file again.',
    'The start of stage-b (binding withdrawn) was withdrawn before it ran.',
    'The start of stage-b (binding unread) was prepared, but its start request does not read; archon start inspect start-unread shows it.',
    "The start of stage-b (binding waits) waits for host 'install' to prepare it on its next drain.",
    'The start of stage-b (binding hostless) waits to be prepared, but its binding names no host.',
    'The start of stage-b (binding busy) is being prepared.',
    "The start of stage-b (binding broke) did not begin: the checkout is gone. Its host's next drain prepares it again.",
    'The start of stage-b (binding refused) was refused: the resource is held; once its cause is fixed: archon start retry --start start-refused.',
    'The start of stage-b (binding final) was refused: the inputs do not match.',
    'The start of its workflow (binding nothing) was not started: no binding matched.',
  ]);
});

test('a hand-off retry words a prepared start the same way, under its file', async () => {
  const text = await TRIGGER_OPERATION_TEXT.triggerRetryHandOff.text(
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
              bindings: [
                binding('build-after-plan', {
                  status: 'complete',
                  disposition: {
                    status: 'queued',
                    requestId: 'req-5',
                    blocker: { kind: 'request', id: 'req-4' },
                  },
                }),
              ],
            },
          ],
        },
      ],
    },
    store
  );
  expect(text).toContain(
    '    The start of stage-b (binding build-after-plan) is queued behind request req-4; archon start inspect req-5 shows it.'
  );
  expect(text).not.toContain('is complete');
});

test('a withdrawn start says whether it was queued, not yet prepared or refused', async () => {
  const { text } = START_OPERATION_TEXT.startWithdraw;
  const start = {
    startId: 's1',
    receiptId: 'r1',
    bindingId: 'build',
    source: 'not_captured',
  } as const;
  expect(await text({ ...start, from: 'unprepared' }, store)).toBe(
    'Withdrew start s1 before it was prepared; it had captured no source.'
  );
  expect(await text({ ...start, from: 'refused' }, store)).toContain('out of attention');
  // One an older binary recorded has no id, so its receipt and binding name it.
  expect(await text({ ...start, startId: null, from: 'unprepared' }, store)).toContain(
    'the start of receipt r1 (binding build)'
  );
  expect(await text({ startId: 'req-1', requestId: 'req-1', source: 'released' }, store)).toBe(
    'Withdrew queued start req-1; its captured source was released.'
  );
});
