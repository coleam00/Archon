/**
 * How the trigger operations (`trigger retry`, by receipt or by a stopped item's ref, and the
 * repairs `trigger withdraw` and `trigger recover-preparation`) read as CLI text. The command
 * itself is the operator table's (`./operator-operations`); a refusal prints its message.
 */
import type { AttentionStart } from '@archon/core/operations/attention-operations';
import type {
  TriggerRetryResult,
  TriggerWithdrawResult,
  triggerOperationEntries,
} from '@archon/core/operations/trigger-operations';
import { snapshotNote } from '@archon/core/operations/trigger-retry';
import { refusalRetryCommand } from '@archon/workflows/trigger-commands';
import type { OperationText } from './operator-operations';
import { OPERATION_EXITS } from '../utils/exit-codes';

type TriggerEntries = typeof triggerOperationEntries;

/** What each trigger operation prints. */
export const TRIGGER_OPERATION_TEXT: {
  [Name in keyof TriggerEntries]: OperationText<TriggerEntries[Name], Name>;
} = {
  triggerRetry: {
    text: async result => retryText(result).join('\n'),
    // A message that did not start needs the operator, so the command does not read as clean.
    exitCode: result =>
      'notStarted' in result && result.notStarted.length > 0
        ? OPERATION_EXITS.triggerRetry.messagesLeft.code
        : 0,
  },
  triggerWithdraw: {
    text: async result =>
      result.source === 'not_captured'
        ? withdrawnBinding(result)
        : `Withdrew queued request ${result.requestId}; ${withdrawnSource(result)}`,
    // A source left on disk needs the operator, so the command does not read as clean.
    exitCode: result =>
      result.source === 'left' ? OPERATION_EXITS.triggerWithdraw.sourceLeft.code : 0,
  },
  triggerRecoverPreparation: {
    text: async result =>
      `Binding ${result.bindingId} of receipt ${result.receiptId} is pending again; its host's next drain prepares it (archon trigger drain --host <host-id>).`,
  },
};

function withdrawnBinding({
  receiptId,
  bindingId,
  from,
  messages,
}: Extract<TriggerWithdrawResult, { receiptId: string }>): string {
  if (messages !== undefined)
    return `Withdrew ${messages === 1 ? '1 message' : `${String(messages)} messages`} that binding ${bindingId} refused for the same fault, up to receipt ${receiptId}: none of them starts, also when sent again. Any message that came later stays in attention.`;
  return from === 'refused'
    ? `Withdrew the refused start of receipt ${receiptId} (binding ${bindingId}): it will not run and is out of attention. Its refusal stays readable: archon trigger inspect ${receiptId}`
    : `Withdrew the start of receipt ${receiptId} (binding ${bindingId}) before it was prepared; it had captured no source.`;
}

function withdrawnSource(result: Extract<TriggerWithdrawResult, { requestId: string }>): string {
  switch (result.source) {
    case 'released':
      return 'its captured source was released.';
    case 'unreadable_launch':
      return 'its launch did not read, so no source was found to remove.';
    case 'left':
      return `its source was not removed: ${result.problem}`;
  }
}

function retryText(result: TriggerRetryResult): string[] {
  if ('ref' in result) return handOffText(result);
  return 'notStarted' in result ? messagesText(result) : receiptText(result);
}

/** The messages of one entry: how many started and did not, each start, then each reason once. */
function messagesText({
  bindingId,
  started,
  notStarted,
}: Extract<TriggerRetryResult, { notStarted: unknown }>): string[] {
  const recorded = notStarted.flatMap(({ start }) => start ?? []).length;
  return [
    `Of the messages binding ${bindingId} refused for this fault, ${String(started.length)} started and ${String(notStarted.length)} did not.`,
    ...started.flatMap(({ receiptId, retries, replay, start }) => [
      `Message ${retries} ${replay ? 'had already started' : 'started'} as receipt ${receiptId}:`,
      ...startLines(start).map(line => `  ${line}`),
    ]),
    ...[...new Set(notStarted.map(({ reason }) => reason))].flatMap(reason => {
      const same = notStarted.filter(message => message.reason === reason);
      return [
        `Not started (${String(same.length)}): ${reason}`,
        ...same.flatMap(({ receiptId, start }) =>
          start === undefined
            ? []
            : [`  message ${receiptId}, its start now receipt ${start.receiptId}: ${start.command}`]
        ),
      ];
    }),
    ...(recorded === 0 ? [] : ['Attention may not list a start named above, so keep its command.']),
    ...(recorded === notStarted.length
      ? []
      : [
          'A message with no command above stays in attention while it is refused: archon workflow attention',
        ]),
  ];
}

/** A refused start started again: its new receipt and where its start stands. */
function receiptText(result: Extract<TriggerRetryResult, { receiptId: string }>): string[] {
  return [
    result.replay
      ? `Receipt ${result.retries} was already started again as ${result.receiptId}; nothing was started again.`
      : `Retried receipt ${result.retries} as ${result.receiptId}${result.granted ? ', granted one more start past its start limit' : ''}.`,
    ...startLines(result.start),
    ...(result.snapshot ? [snapshotNote(result)] : []),
    `See it: archon trigger inspect ${result.receiptId}`,
  ];
}

/** A hand-off finished: each file the stop listed, and each start it made or refused. */
function handOffText(result: Extract<TriggerRetryResult, { ref: string }>): string[] {
  return [
    `Handed the end of run ${result.runId} on to the trigger files its stop listed:`,
    ...result.files.flatMap(file => {
      switch (file.status) {
        case 'handed_on':
          return [
            `  ${file.file}: ${file.starts.length === 0 ? 'binds nothing of this run; nothing started' : 'handed on'}`,
            ...file.starts.flatMap(start => [
              ...startLines(start).map(line => `    ${line}`),
              `    See it: archon trigger inspect ${start.receiptId}`,
            ]),
          ];
        case 'replay':
          return [`  ${file.file}: already handed on; nothing was started again`];
        case 'still_unread':
          return [`  ${file.file}: still does not read: ${file.reason}`, `    fix: ${file.fix}`];
        case 'waits_for_asks':
          return [
            `  ${file.file}: the asks the run left are still open; their settlement hands it on`,
          ];
      }
    }),
  ];
}

/** Where one start stands, a sentence per binding, and why it was not started when it was not. */
function startLines(start: AttentionStart): string[] {
  return [
    ...(start.outcome === 'unmatched' && start.reason !== undefined
      ? [`Not started: ${start.reason}`]
      : []),
    ...start.bindings.map(binding => bindingLine(start.receiptId, binding)),
    ...(start.unread === undefined
      ? []
      : [`Where the start stands could not be read: ${start.unread}.`]),
  ];
}

/**
 * Where one binding's start stands, as its receipt records it and no further. The switches
 * have no default, so a new preparation status or disposition fails the type-check until it
 * has its sentence.
 */
function bindingLine(receiptId: string, binding: AttentionStart['bindings'][number]): string {
  const subject = `The start of ${binding.workflow ?? 'its workflow'} (binding ${binding.bindingId})`;
  switch (binding.status) {
    case 'complete':
      return binding.withdrawn
        ? `${subject} was ${binding.refusal === null ? '' : 'refused, then '}withdrawn before it ran.`
        : admissionLine(subject, receiptId, binding.disposition);
    case 'pending':
    case 'failed':
      if (binding.error !== null)
        return `${subject} did not begin: ${binding.error}. Its host's next drain prepares it again.`;
      return binding.hostId === null
        ? `${subject} waits to be prepared, but its binding names no host.`
        : `${subject} waits for host '${binding.hostId}' to prepare it on its next drain.`;
    case 'preparing':
      return `${subject} is being prepared.`;
    case 'rejected':
      return `${subject} was refused${binding.error === null ? '' : `: ${binding.error}`}${binding.retryable ? `; once its cause is fixed: ${refusalRetryCommand({ receipt: receiptId, binding: binding.bindingId }, binding.refusal)}` : ''}.`;
    case 'unmatched':
      return `${subject} was not started: no binding matched.`;
  }
}

/**
 * A prepared start, by what admission decided: preparing a start is not running it, and an
 * admitted run has not necessarily started.
 */
function admissionLine(
  subject: string,
  receiptId: string,
  disposition: AttentionStart['bindings'][number]['disposition']
): string {
  if (disposition === null)
    return `${subject} was prepared, but its start request does not read; archon trigger inspect ${receiptId} shows it.`;
  switch (disposition.status) {
    case 'admitted':
      return `${subject} was admitted as run ${disposition.runId}, which has not necessarily started yet; archon workflow get ${disposition.runId} shows it.`;
    case 'queued':
      return `${subject} is queued as request ${disposition.requestId} behind ${disposition.blocker.kind} ${disposition.blocker.id}; archon trigger inspect ${disposition.requestId} shows it.`;
    case 'skipped':
      return `${subject} was skipped: its resource was full, behind ${disposition.blocker.kind} ${disposition.blocker.id}, and its binding skips rather than queues, so it will not run. Once the resource is free, start its workflow by hand with the inputs archon trigger inspect ${receiptId} shows, or, if a trigger file made the start, fire that file again.`;
  }
}
