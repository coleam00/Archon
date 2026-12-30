/** What the attention entry of the messages a rule refused for one fault says. */
import type { RefusedStartQueueItem } from './attention-queue';
import { refusedMessagesFixLines } from './schemas/binding-refusal';
import { withdrawCommand } from './trigger-commands';

/**
 * The messages one rule refused for the same fault: how many, which rule and why, when they
 * came, what to fix, what then starts them, and the one withdrawal that closes the entry. It
 * names the newest message, so that withdrawal takes those listed here and none that came since.
 */
export function refusedMessagesLines(
  start: RefusedStartQueueItem['start'],
  messages: NonNullable<RefusedStartQueueItem['messages']>
): string[] {
  const { source, count, firstReceivedAt, lastReceivedAt } = messages;
  const { receiptId, bindingId, workflow, reasonText } = start;
  const [what, them, all] =
    count === 1
      ? ['1 message', 'it', 'it']
      : [`${String(count)} messages`, 'them', `all ${String(count)}`];
  return [
    `${what} to binding ${bindingId} of source ${source} started nothing (it starts ${workflow ?? 'a workflow its source did not name'}): ${reasonText}`,
    count === 1
      ? `it came ${lastReceivedAt}`
      : `the first came ${firstReceivedAt}, the last ${lastReceivedAt}`,
    ...refusedMessagesFixLines(start, messages),
    'a later message that fits starts its own run and does not clear this',
    `or, when nobody wants ${them} any more, withdraw ${all}, which starts nothing, also when sent again, and closes this entry until a new message has the fault: ${withdrawCommand(receiptId, bindingId, { sameFault: true })}`,
    `see the newest refusal: archon trigger inspect ${receiptId}`,
  ];
}
