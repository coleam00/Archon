/** What the attention entry of the messages a rule refused for one fault says. */
import type { RefusedStartQueueItem } from './attention-queue';
import { refusedMessagesFixLines } from './schemas/binding-refusal';
import { inspectStartCommand, withdrawCommand } from './start-commands';

/** The messages one rule refused for the same fault, as one clause: how many, which rule and why. */
export function refusedMessagesText(
  { bindingId, workflow, reasonText }: RefusedStartQueueItem['start'],
  { source, count }: NonNullable<RefusedStartQueueItem['messages']>
): string {
  return `${count === 1 ? '1 message' : `${String(count)} messages`} to binding ${bindingId} of source ${source} started nothing (it starts ${workflow ?? 'a workflow its source did not name'}): ${reasonText}`;
}

/**
 * The same messages in full: that clause, when they came, what to fix, what then starts them, and
 * the one withdrawal that closes the entry. It names the newest message, so that withdrawal
 * takes those listed here and none that came since.
 */
export function refusedMessagesLines(
  start: RefusedStartQueueItem['start'],
  messages: NonNullable<RefusedStartQueueItem['messages']>
): string[] {
  const { count, firstReceivedAt, lastReceivedAt } = messages;
  const [them, all] = count === 1 ? ['it', 'it'] : ['them', `all ${String(count)}`];
  return [
    refusedMessagesText(start, messages),
    count === 1
      ? `it came ${lastReceivedAt}`
      : `the first came ${firstReceivedAt}, the last ${lastReceivedAt}`,
    ...refusedMessagesFixLines(start, messages),
    'a later message that fits starts its own run and does not clear this',
    `or, when nobody wants ${them} any more, withdraw ${all}, which starts nothing, also when sent again, and closes this entry until a new message has the fault: ${withdrawCommand(start, { sameFault: true })}`,
    `see the newest refusal: ${inspectStartCommand(start)}`,
  ];
}
