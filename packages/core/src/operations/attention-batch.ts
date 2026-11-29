/**
 * Batch answer a class of open attention queue items selected by scope and exact label
 * match (#6028). Every matched item goes through `answerAttentionItem`, preserving the
 * single authorization, validation, revision check, actor attribution, and persistence path.
 */
import {
  listAttentionQueue,
  selectAttentionQueue,
  type AttentionQueueItem,
  type AttentionQueueScope,
} from '@archon/workflows/attention-queue';
import { splitAttentionRead } from '@archon/workflows/schemas/attention-degraded';
import type { AttentionLabels } from '@archon/workflows/schemas/wait-node';
import {
  answerAttentionItem,
  settledWithNothingStarted,
  type AttentionItemAnswerResult,
  type AttentionItemDeps,
} from './attention-items';
import type { RunActor } from './run-authorization';
import type { RecordSurface } from '@archon/workflows/schemas/record-surface';
import {
  AttentionAnswerInvalidError,
  RecommendationRefusedError,
  StaleGateAnswerError,
  type AttentionAnswerRequest,
} from './workflow-operations';

export interface AttentionBatchRequest {
  scope: AttentionQueueScope;
  labels: Readonly<AttentionLabels>;
  answer: AttentionAnswerRequest;
  revisions?: Readonly<Record<string, number>>;
}

export interface BatchAnsweredEntry {
  ref: string;
  kind: 'ask_answered' | 'answered';
  runId?: string;
  settled?: boolean;
  nothingStarted?: true;
  cancelled?: boolean;
  continues?: boolean;
}

export interface BatchRefusedEntry {
  ref: string;
  reason: string;
  expected?: number;
  actual?: number;
}

export interface BatchSkippedEntry {
  ref: string;
  reason: 'unchanged' | 'none' | 'moved';
}

export interface AttentionBatchResult {
  matched: number;
  answered: BatchAnsweredEntry[];
  refused: BatchRefusedEntry[];
  skipped: BatchSkippedEntry[];
}

export type AttentionBatchPartialResult = Pick<
  AttentionBatchResult,
  'answered' | 'refused' | 'skipped'
>;

/**
 * Thrown when an unexpected non-refusal error interrupts `answerAttentionClass` after
 * earlier items in the batch already answered, skipped, or refused.
 */
export class AttentionBatchPartialError extends Error {
  readonly partial: AttentionBatchPartialResult;

  constructor(cause: unknown, partial: AttentionBatchPartialResult) {
    super(cause instanceof Error ? cause.message : String(cause), { cause });
    this.name = 'AttentionBatchPartialError';
    this.partial = partial;
  }
}

function recordOutcome(
  item: AttentionQueueItem,
  result: AttentionItemAnswerResult,
  into: Pick<AttentionBatchResult, 'answered' | 'refused' | 'skipped'>
): void {
  switch (result.kind) {
    case 'ask_answered':
      into.answered.push({
        ref: item.ref,
        kind: 'ask_answered',
        settled: result.settled,
        ...(settledWithNothingStarted(result) ? { nothingStarted: true } : {}),
      });
      return;
    case 'answered':
      into.answered.push({
        ref: item.ref,
        kind: 'answered',
        runId: result.item.run.id,
        cancelled: result.cancelled,
        continues: result.continues,
      });
      return;
    case 'unchanged':
    case 'none':
    case 'moved':
      into.skipped.push({ ref: item.ref, reason: result.kind });
      return;
    case 'stale_revision':
      into.refused.push({
        ref: item.ref,
        reason: 'stale_revision',
        expected: result.expected,
        actual: result.actual,
      });
      return;
    case 'takes_no_answer':
      into.refused.push({ ref: item.ref, reason: 'takes_no_answer' });
      return;
    case 'refused':
      into.refused.push({ ref: item.ref, reason: result.reason });
      return;
    case 'unknown':
      into.refused.push({ ref: item.ref, reason: 'unknown' });
      return;
  }
}

/**
 * List open queue items matching `request.scope` and non-empty `request.labels`, and answer
 * each matched item through `answerAttentionItem`.
 */
export async function answerAttentionClass(
  deps: AttentionItemDeps,
  request: AttentionBatchRequest,
  actor: RunActor,
  via: RecordSurface
): Promise<AttentionBatchResult> {
  if (Object.keys(request.labels).length === 0) {
    throw new Error('Batch answering requires at least one non-empty label filter.');
  }
  const { values } = splitAttentionRead(await listAttentionQueue(deps.queue));
  const selected = selectAttentionQueue(values, {
    scope: request.scope,
    labels: request.labels,
    order: { by: 'age' },
  });
  const result: AttentionBatchResult = {
    matched: selected.length,
    answered: [],
    refused: [],
    skipped: [],
  };
  for (const item of selected) {
    const expectedRevision = request.revisions?.[item.ref] ?? item.revision;
    try {
      const outcome = await answerAttentionItem(deps, item.ref, request.answer, actor, via, {
        expectedRevision,
      });
      recordOutcome(item, outcome, result);
    } catch (error) {
      if (
        error instanceof AttentionAnswerInvalidError ||
        error instanceof RecommendationRefusedError ||
        error instanceof StaleGateAnswerError
      ) {
        result.refused.push({ ref: item.ref, reason: error.message });
      } else if (
        result.answered.length > 0 ||
        result.refused.length > 0 ||
        result.skipped.length > 0
      ) {
        throw new AttentionBatchPartialError(error, {
          answered: result.answered,
          refused: result.refused,
          skipped: result.skipped,
        });
      } else {
        throw error;
      }
    }
  }
  return result;
}
