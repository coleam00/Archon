import { describe, expect, test } from 'bun:test';
import type {
  AnswerAttentionItemResult,
  AttentionStart,
} from '@archon/core/operations/attention-operations';
import type { AttentionQueueItem } from '@archon/workflows/attention-queue';
import { ATTENTION_OPERATION_TEXT, settlementText, startsText } from './attention-operation-text';

const ITEM = {
  kind: 'attention',
  ref: 'ask:a1',
  item: { id: 'item-1', projectKey: 'acme/widgets', key: 'issue-7' },
} as AttentionQueueItem;

const store = { getWorkflowRun: async () => null };
const served = async (): Promise<ReadonlySet<string>> => new Set(['factory-host']);

const start = (fields: Partial<AttentionStart>): AttentionStart => ({
  receiptId: 'receipt-1',
  outcome: 'matched',
  bindings: [],
  ...fields,
});

describe('the starts a settling close reports', () => {
  test('a start whose state could not be read names its receipt, without failing the answer', async () => {
    const text = await startsText(
      { item: ITEM, starts: [start({ unread: 'receipt read unavailable' })] },
      store,
      served
    );
    expect(text).toContain('receipt read unavailable');
    expect(text).toContain('archon trigger inspect receipt-1');
  });

  test('a start waiting for its host says whether this install drains that host', async () => {
    const waiting = start({
      bindings: [
        {
          bindingId: 'build',
          hostId: 'factory-host',
          workflow: 'build',
          status: 'pending',
          error: null,
          retryable: false,
        },
      ],
    });
    const text = await startsText({ item: ITEM, starts: [waiting] }, store, served);
    expect(text).toContain("waits on host 'factory-host'");
    expect(text).toContain('Receipt receipt-1');
  });

  test('a refused binding is not started and says how to start the stage by hand', async () => {
    const binding = { bindingId: 'build', hostId: null, workflow: 'build', error: 'Checkout: x' };
    const refused = start({
      outcome: 'unmatched',
      reason: 'no binding names drop',
      bindings: [{ ...binding, status: 'rejected', retryable: true }],
    });
    const text = await startsText({ item: ITEM, starts: [refused] }, store, served);
    expect(text).toContain('The next stage was not started: no binding names drop');
    expect(text).toContain('archon trigger retry --receipt receipt-1 --binding build');
    expect(text).toContain('--item issue-7');
    // A refusal that recorded no start is not offered the retry.
    const unrecorded = start({
      outcome: 'unmatched',
      reason: 'no binding names drop',
      bindings: [{ ...binding, status: 'rejected', retryable: false }],
    });
    const manual = await startsText({ item: ITEM, starts: [unrecorded] }, store, served);
    expect(manual).not.toContain('archon trigger retry');
    expect(manual).toContain('--item issue-7');
  });

  test('a binding refused in preparation names the retry of that binding', async () => {
    const binding = { bindingId: 'build', hostId: 'h', workflow: 'build', error: 'no provider' };
    const refused = start({ bindings: [{ ...binding, status: 'rejected', retryable: true }] });
    const text = await startsText({ item: ITEM, starts: [refused] }, store, served);
    expect(text).toContain('archon trigger retry --receipt receipt-1 --binding build');
    // A failed preparation is its host's to prepare again; retry would refuse it.
    const failed = start({ bindings: [{ ...binding, status: 'failed', retryable: false }] });
    const again = await startsText({ item: ITEM, starts: [failed] }, store, served);
    expect(again).not.toContain('archon trigger retry');
    expect(again).toContain("host's next drain prepares it again");
  });
});

describe('a start text that cannot be read', () => {
  test('is reported beside the recorded answer, naming the receipt, and does not throw', async () => {
    const failing = {
      getWorkflowRun: async () => {
        throw new Error('database locked');
      },
    };
    const refused = start({ outcome: 'unmatched', reason: 'no binding names drop' });
    const asked = {
      ...ITEM,
      askedIn: { runId: 'run-left', workflow: 'plan' },
    } as AttentionQueueItem;
    const text = await startsText({ item: asked, starts: [refused] }, failing, served);
    expect(text).toContain('database locked');
    expect(text).toContain('receipt-1');
  });
});

describe('a settling close that starts nothing', () => {
  test('says nothing was started, so a choice no binding names reads as a stop', () => {
    expect(settlementText({ settled: true, nothingStarted: true }, '')).toContain(
      'nothing was started'
    );
    expect(settlementText({ settled: true }, '')).not.toContain('nothing was started');
  });
});

test('a gate reject whose cleanup failed prints each warning after the cancellation', async () => {
  const result = {
    ref: 'run-1:p1',
    answered: 'run',
    action: 'answer',
    item: { kind: 'awaiting_response', ref: 'run-1:p1' },
    runId: 'run-1',
    continues: false,
    cancelled: true,
    cleanupWarnings: ['container archon-1 was not removed'],
  } as AnswerAttentionItemResult;
  expect(await ATTENTION_OPERATION_TEXT.answer.text(result, store)).toBe(
    'Answered run-1:p1 (run run-1). The gate has no rework path, so the run is cancelled.\n' +
      'Warning: container archon-1 was not removed'
  );
});
