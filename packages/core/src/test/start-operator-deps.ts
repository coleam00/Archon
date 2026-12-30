/**
 * Operator deps over which a chat dispatch test starts a run through the real `runStart`: its
 * store records the receipt the operation writes, and reads it back as `answer` says the host's
 * drain left it. Import it after `orchestrator-agent-harness`, so the operation reads the
 * harness's mocks.
 */
import { randomUUID } from 'node:crypto';
import type { BindingRefusal } from '@archon/workflows/schemas/binding-refusal';
import type {
  ResourceStartDisposition,
  SourceReceiptAcceptance,
} from '@archon/workflows/schemas/resource-start';
import type { StartReceiptInspection } from '@archon/workflows/resource-start-store';
import type { OperatorDeps } from '../operations/operator-operations';
import type { Codebase, Conversation } from '../types';
import { depsWith, operatorDepsWith } from './operator-deps';

/** Where the drain left the start: admitted, queued behind a run, refused, not prepared, or unreadable. */
export type StartAnswer =
  | { status: 'admitted' }
  | { status: 'queued'; behindRun: string }
  | { status: 'refused'; refusal: BindingRefusal }
  | { status: 'pending' }
  | { status: 'damaged'; error: string };

function inspectionOf(
  written: SourceReceiptAcceptance,
  answer: StartAnswer,
  ids: { requestId: string; runId: string }
): StartReceiptInspection {
  const { receipt } = written;
  const disposition: ResourceStartDisposition | null =
    answer.status === 'admitted'
      ? { status: 'admitted', requestId: ids.requestId, runId: ids.runId }
      : answer.status === 'queued'
        ? {
            status: 'queued',
            requestId: ids.requestId,
            blocker: { kind: 'run', id: answer.behindRun },
          }
        : null;
  const status =
    answer.status === 'refused' ? 'rejected' : answer.status === 'pending' ? 'pending' : 'complete';
  return {
    id: receipt.id,
    sourceInstanceId: receipt.sourceInstanceId,
    deliveryId: receipt.deliveryId,
    contentDigest: receipt.contentDigest,
    receivedAt: receipt.receivedAt,
    occurredAt: receipt.occurredAt,
    sourceActor: receipt.sourceActor,
    itemKey: null,
    retries: null,
    firedSource: null,
    outcome: written.outcome,
    reason: null,
    bindings: (answer.status === 'damaged' ? [] : written.bindings).map(intent => ({
      startId: ids.requestId,
      codebaseId: null,
      receiptId: receipt.id,
      bindingId: intent.bindingId,
      bindingRevision: intent.bindingRevision,
      hostId: intent.hostId,
      status,
      ownerId: null,
      error: null,
      forgeRefusal: null,
      intent,
      requestId: null,
      requestStatus: null,
      disposition,
      withdrawn: false,
      retriedBy: null,
      ...(answer.status === 'refused' ? { refusal: answer.refusal } : {}),
    })),
    damagedBindings:
      answer.status === 'damaged'
        ? written.bindings.map(({ bindingId }) => ({
            bindingId,
            startId: ids.requestId,
            error: answer.error,
          }))
        : [],
  };
}

/**
 * Deps that start a run in `codebase` for `conversation` through `runStart`, as the operator
 * the host names, and answer as `answer` says. `written` holds each start the operation wrote, all
 * read back under `startId`.
 */
export function startOperatorDeps(
  codebase: Codebase,
  conversation: Pick<Conversation, 'id' | 'platform_type' | 'user_id'>,
  answer: StartAnswer = { status: 'admitted' }
): { deps: OperatorDeps; written: SourceReceiptAcceptance[]; startId: string; runId: string } {
  const written: SourceReceiptAcceptance[] = [];
  const ids = { requestId: randomUUID(), runId: randomUUID() };
  const codebases = {
    listCodebaseClaims: async () => [codebase],
    getCodebase: async (id: string) => (id === codebase.id ? codebase : null),
  };
  const deps = operatorDepsWith({
    runTargets: depsWith<OperatorDeps['runTargets']>({ codebases }, 'run target dep'),
    runStart: depsWith<OperatorDeps['runStart']>(
      {
        store: depsWith<OperatorDeps['runStart']['store']>(
          {
            acceptStartReceipt: async (accepted: SourceReceiptAcceptance) => {
              written.push(accepted);
              return { receiptId: accepted.receipt.id, replay: false };
            },
            getStartReceipt: async id => {
              const accepted = written.find(start => start.receipt.id === id);
              return accepted === undefined ? null : inspectionOf(accepted, answer, ids);
            },
            recordAnswerOwed: async () => undefined,
          },
          'start store method'
        ),
        codebases,
        conversations: {
          getConversationById: async id =>
            id === conversation.id ? ({ ...conversation } as Conversation) : null,
        },
        distinctUsers: () => false,
        hostId: async () => 'chat-test-host',
        discoveryCwd: undefined,
        started: async () => undefined,
        runAs: async () => 'operator-user',
      },
      'run start dep'
    ),
  });
  return { deps, written, startId: ids.requestId, runId: ids.runId };
}

/**
 * `deps` (such as `resumeOperatorDeps`') that can also start through `start`'s `runStart`, so a
 * test that resumes can prove whether a fresh start was written beside it.
 */
export function withStartDeps(deps: OperatorDeps, start: OperatorDeps): OperatorDeps {
  return operatorDepsWith({
    ...deps,
    runStart: start.runStart,
    runTargets: depsWith<OperatorDeps['runTargets']>(
      { ...deps.runTargets, ...start.runTargets },
      'run target dep'
    ),
  });
}
