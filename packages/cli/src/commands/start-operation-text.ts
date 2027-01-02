/**
 * How the start operations (`start retry`, and the repairs `start withdraw` and
 * `start recover-preparation`) read as CLI text, and where a start they name stands (`startLines`).
 * The command itself is the operator table's (`./operator-operations`); a refusal prints its message.
 */
import type { AttentionStart } from '@archon/core/operations/attention-operations';
import type {
  StartRetryResult,
  StartWithdrawResult,
  startOperationEntries,
} from '@archon/core/operations/start-operations';
import type { WithdrawnSource } from '@archon/core/workflows/queued-launch-source';
import { snapshotNote } from '@archon/core/operations/start-retry';
import { preparationRetryText } from '@archon/workflows/schemas/preparation-retry';
import {
  inspectStartCommand,
  refusalRetryCommand,
  replacedStartText,
  type StartName,
  startText,
} from '@archon/workflows/start-commands';
import type { OperationText } from './operator-operations';
import { OPERATION_EXITS } from '../utils/exit-codes';

type StartEntries = typeof startOperationEntries;

/** What each start operation prints. */
export const START_OPERATION_TEXT: {
  [Name in keyof StartEntries]: OperationText<StartEntries[Name], Name>;
} = {
  startRetry: {
    text: async result => retryText(result).join('\n'),
    // A message that did not start needs the operator, so the command does not read as clean.
    exitCode: result =>
      'notStarted' in result && result.notStarted.length > 0
        ? OPERATION_EXITS.startRetry.messagesLeft.code
        : 0,
  },
  startWithdraw: {
    text: async result =>
      result.source === 'not_captured'
        ? withdrawnBinding(result)
        : `Withdrew queued start ${result.startId}; ${withdrawnSource(result)}`,
    // A source left on disk needs the operator, so the command does not read as clean.
    exitCode: result =>
      result.source === 'left' ? OPERATION_EXITS.startWithdraw.sourceLeft.code : 0,
  },
  startRecoverPreparation: {
    text: async result =>
      `${sentence(startText(result))} is pending again; its host's next drain prepares it (archon trigger drain --host <host-id>).`,
  },
};

const sentence = (text: string): string => text.charAt(0).toUpperCase() + text.slice(1);

function withdrawnBinding(start: Extract<StartWithdrawResult, { receiptId: string }>): string {
  const { bindingId, from, messages } = start;
  if (messages !== undefined)
    return `Withdrew ${messages === 1 ? '1 message' : `${String(messages)} messages`} that binding ${bindingId} refused for the same fault, up to ${startText(start)}: none of them starts, also when sent again. Any message that came later stays in attention.`;
  return from === 'refused'
    ? `Withdrew refused ${startText(start)}: it will not run and is out of attention. Its refusal stays readable: ${inspectStartCommand(start)}`
    : `Withdrew ${startText(start)} before it was prepared; it had captured no source.`;
}

/** That a queued start a command refused was withdrawn, and a source it left on disk. */
export const withdrawnText = (withdrawn: WithdrawnSource): string =>
  withdrawn.source === 'left'
    ? `It was withdrawn, but ${withdrawnSource(withdrawn)}`
    : 'It was withdrawn.';

function withdrawnSource(result: WithdrawnSource): string {
  switch (result.source) {
    case 'released':
      return 'its captured source was released.';
    case 'unreadable_launch':
      return 'its launch did not read, so no source was found to remove.';
    case 'left':
      return `its source was not removed: ${result.problem}`;
  }
}

function retryText(result: StartRetryResult): string[] {
  return 'notStarted' in result ? messagesText(result) : oneRetryText(result);
}

/** The messages of one entry: how many started and did not, each start, then each reason once. */
function messagesText({
  bindingId,
  started,
  notStarted,
}: Extract<StartRetryResult, { notStarted: unknown }>): string[] {
  const recorded = notStarted.flatMap(({ start }) => start ?? []).length;
  return [
    `Of the messages binding ${bindingId} refused for this fault, ${String(started.length)} started and ${String(notStarted.length)} did not.`,
    ...started.flatMap(({ startId, receiptId, retries, replay, start }) => [
      `Message ${retries} ${replay ? 'had already started' : 'started'} as ${startText({ startId, receiptId })}:`,
      ...startLines(start).map(line => `  ${line}`),
    ]),
    ...[...new Set(notStarted.map(({ reason }) => reason))].flatMap(reason => {
      const same = notStarted.filter(message => message.reason === reason);
      return [
        `Not started (${String(same.length)}): ${reason}`,
        ...same.flatMap(({ receiptId, start }) =>
          start === undefined
            ? []
            : [`  message ${receiptId}, now ${startText(start)}: ${start.command}`]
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

/** A refused start started again: its new start and where that stands. */
function oneRetryText(result: Extract<StartRetryResult, { receiptId: string }>): string[] {
  const refused = startText({ startId: result.retriesStartId, receiptId: result.retries });
  return [
    result.replay
      ? `${sentence(refused)} was already started again as ${startText(result)}; nothing was started again.`
      : `Retried ${refused} as ${startText(result)}${result.granted ? ', granted one more start past its start limit' : ''}.`,
    ...startLines(result.start),
    ...(result.snapshot ? [snapshotNote(result)] : []),
    `See it: ${inspectStartCommand(result)}`,
  ];
}

/** Where one start stands, a sentence per binding, and why it was not started when it was not. */
export function startLines(start: AttentionStart): string[] {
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
  const name = { startId: binding.startId, receiptId, bindingId: binding.bindingId };
  const subject = `The start of ${binding.workflow ?? 'its workflow'} (binding ${binding.bindingId})`;
  switch (binding.status) {
    case 'complete':
      return endedLine(subject, binding) ?? admissionLine(subject, name, binding.disposition);
    case 'pending':
    case 'failed':
      if (binding.error !== null)
        return binding.retry === null
          ? `${subject} did not begin: ${binding.error}. Its host's next drain prepares it again.`
          : `${subject} did not begin: ${binding.error}. It is ${preparationRetryText(binding.retry)}.`;
      return binding.hostId === null
        ? `${subject} waits to be prepared, but its binding names no host.`
        : `${subject} waits for host '${binding.hostId}' to prepare it on its next drain.`;
    case 'preparing':
      return `${subject} is being prepared.`;
    case 'rejected':
      return `${subject} was refused${binding.error === null ? '' : `: ${binding.error}`}${binding.retryable ? `; once its cause is fixed: ${refusalRetryCommand(name, binding.refusal)}` : ''}.`;
    case 'unmatched':
      return `${subject} was not started: no binding matched.`;
  }
}

/** A start that ended without a run, withdrawn or replaced; undefined for one that was prepared. */
function endedLine(
  subject: string,
  { replacedBy, withdrawn, refusal }: AttentionStart['bindings'][number]
): string | undefined {
  if (replacedBy !== null) return `${subject} ${replacedStartText(replacedBy)}.`;
  if (!withdrawn) return undefined;
  return `${subject} was ${refusal === null ? '' : 'refused, then '}withdrawn before it ran.`;
}

/**
 * A prepared start, by what admission decided: preparing a start is not running it, and an
 * admitted run has not necessarily started.
 */
function admissionLine(
  subject: string,
  name: StartName,
  disposition: AttentionStart['bindings'][number]['disposition']
): string {
  if (disposition === null)
    return `${subject} was prepared, but its start request does not read; ${inspectStartCommand(name)} shows it.`;
  switch (disposition.status) {
    case 'admitted':
      return `${subject} was admitted as run ${disposition.runId}, which has not necessarily started yet; archon workflow get ${disposition.runId} shows it.`;
    case 'queued':
      return `${subject} is queued behind ${disposition.blocker.kind} ${disposition.blocker.id}; ${inspectStartCommand({ startId: disposition.requestId })} shows it.`;
    case 'skipped':
      return `${subject} was skipped: its resource was full, behind ${disposition.blocker.kind} ${disposition.blocker.id}, and its binding skips rather than queues, so it will not run. Once the resource is free, start its workflow by hand with the inputs ${inspectStartCommand(name)} shows, or, if a trigger file made the start, fire that file again.`;
  }
}
