import { describe, expect, test } from 'bun:test';
import type {
  AnswerAttentionItemResult,
  AttentionStart,
} from '@archon/core/operations/attention-operations';
import type { AttentionQueueItem } from '@archon/workflows/attention-queue';
import type { OperationTextStore } from './operator-operations';
import { ATTENTION_OPERATION_TEXT, settlementText, startsText } from './attention-operation-text';
import { operationTextStore } from '../test-support/operation-text-store';

const ITEM = {
  kind: 'ask',
  ref: 'ask:a1',
  item: { id: 'item-1', projectKey: 'acme/widgets', key: 'issue-7' },
} as AttentionQueueItem;

const store = operationTextStore();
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
    expect(text).toContain('archon start inspect receipt-1');
  });

  test('a start waiting for its host says whether this install drains that host', async () => {
    const waiting = start({
      bindings: [
        {
          startId: 'start-1',
          bindingId: 'build',
          hostId: 'factory-host',
          workflow: 'build',
          status: 'pending',
          error: null,
          retry: null,
          retryable: false,
          refusal: null,
          disposition: null,
          withdrawn: false,
          replacedBy: null,
        },
      ],
    });
    const text = await startsText({ item: ITEM, starts: [waiting] }, store, served);
    expect(text).toContain("waits on host 'factory-host'");
    expect(text).toContain('archon start inspect start-1');
  });

  test('a refused binding is not started and says how to start the stage by hand', async () => {
    const binding = {
      startId: 'start-1',
      bindingId: 'build',
      hostId: null,
      workflow: 'build',
      error: 'Checkout: x',
      retry: null,
      refusal: null,
      disposition: null,
      withdrawn: false,
      replacedBy: null,
    };
    const refused = start({
      outcome: 'unmatched',
      reason: 'no binding names drop',
      bindings: [{ ...binding, status: 'rejected', retryable: true }],
    });
    const text = await startsText({ item: ITEM, starts: [refused] }, store, served);
    expect(text).toContain('The next stage was not started: no binding names drop');
    expect(text).toContain('archon start retry --start start-1');
    expect(text).toContain('--item issue-7');
    // A refusal that recorded no start is not offered the retry.
    const unrecorded = start({
      outcome: 'unmatched',
      reason: 'no binding names drop',
      bindings: [{ ...binding, status: 'rejected', retryable: false }],
    });
    const manual = await startsText({ item: ITEM, starts: [unrecorded] }, store, served);
    expect(manual).not.toContain('archon start retry');
    expect(manual).toContain('--item issue-7');
  });

  test('a binding refused in preparation names the retry of that binding', async () => {
    const binding = {
      startId: 'start-1',
      bindingId: 'build',
      hostId: 'h',
      workflow: 'build',
      error: 'no provider',
      retry: null,
      refusal: null,
      disposition: null,
      withdrawn: false,
      replacedBy: null,
    };
    const refused = start({ bindings: [{ ...binding, status: 'rejected', retryable: true }] });
    const text = await startsText({ item: ITEM, starts: [refused] }, store, served);
    expect(text).toContain('archon start retry --start start-1');
    // At its used limit a plain retry is refused again, so the offer is an admin's grant.
    const limit = {
      name: 'rounds',
      starts: 2,
      granted: 0,
      used: 2,
      bindingId: 'build',
      workflow: 'build',
    };
    const atLimit = start({
      bindings: [
        {
          ...binding,
          status: 'rejected',
          retryable: true,
          refusal: { reason: 'start_limit', limit },
        },
      ],
    });
    expect(await startsText({ item: ITEM, starts: [atLimit] }, store, served)).toContain(
      "an answer to an asks-settled binding that grants 'rounds', or an admin's archon start retry --start start-1 --grant"
    );
    // A failed preparation is its host's to prepare again; retry would refuse it.
    const failed = start({ bindings: [{ ...binding, status: 'failed', retryable: false }] });
    const again = await startsText({ item: ITEM, starts: [failed] }, store, served);
    expect(again).not.toContain('archon start retry');
    expect(again).toContain("host's next drain prepares it again");
  });
});

describe('a start text that cannot be read', () => {
  test('is reported beside the recorded answer, naming the receipt, and does not throw', async () => {
    const failing = operationTextStore({
      getWorkflowRun: async () => {
        throw new Error('database locked');
      },
    });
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

describe("an answer to a run's pause", () => {
  const answered = (
    continuation: Extract<AnswerAttentionItemResult, { answered: 'run' }>['continuation']
  ) =>
    ATTENTION_OPERATION_TEXT.attentionAnswer.text(
      {
        ref: 'ask:w1',
        answered: 'run',
        action: 'answer',
        item: ITEM as Extract<AnswerAttentionItemResult, { answered: 'run' }>['item'],
        runId: 'run-1',
        continuation,
      },
      store as unknown as OperationTextStore
    );

  test.each(['not_scheduled', 'waker_unknown'] as const)(
    'of a run no waker is known to continue (%s) names each waker and the resume',
    async kind => {
      const text = await answered({
        kind,
        wakeWith: [
          'archon workflow wake schedule install',
          'archon serve',
          'archon workflow wake --watch',
        ],
        resumeCommand: 'archon workflow resume --run run-1',
      });
      expect(text).toContain(
        'archon workflow wake schedule install, archon serve, or archon workflow wake --watch (installs nothing and lasts as long as its process)'
      );
      expect(text).toContain('archon workflow resume --run run-1');
    }
  );

  test('of a run no waker continues names only the resume', async () => {
    expect(
      await answered({
        kind: 'not_continuable',
        resumeCommand: 'archon workflow resume --run run-1',
      })
    ).toBe('Answered ask:w1 (run run-1). Continue it with archon workflow resume --run run-1.');
  });
});
