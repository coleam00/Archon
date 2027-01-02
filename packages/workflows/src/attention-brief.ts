/**
 * What an attention queue item says first, on one line: the lead the CLI's list and single read
 * print over how to act on it (`run-needs-text.ts`), and all that a list of items (`item-list.ts`)
 * and the CLI's watch say of it beside its ref.
 */
import {
  isHeldByRun,
  type AttentionQueueItem,
  type RunAttentionQueueItem,
} from './attention-queue';
import { usageLimitName } from './attention-queue-item';
import { attentionItemWithoutRunLines, stalledLines } from './attention-text';
import { oneLine } from './one-line';
import { ownerElsewhereLines } from './owner-elsewhere-text';
import { ownerLostReason } from './owner-lost-text';
import { unreadableLead } from './stuck-run';

const BRIEF_LENGTH = 200;

/**
 * The first line of a message that says anything, cut to a length one line can carry. It ends in
 * `…` whenever it leaves something out: the rest of that line, or lines after it.
 */
export function briefLine(message: string): string {
  const [first = '', ...rest] = message
    .split('\n')
    .map(oneLine)
    .filter(line => line !== '');
  if (first.length > BRIEF_LENGTH) return `${first.slice(0, BRIEF_LENGTH - 1)}…`;
  return rest.length > 0 ? `${first} …` : first;
}

/**
 * The limit a usage-limit item waits on, by its provider when the wait recorded one, and the
 * credential that ran out when its failure recorded it.
 */
export const usageLimitItemName = (
  item: Extract<AttentionQueueItem, { kind: 'usage_limit' }>
): string =>
  item.provider === undefined
    ? 'usage or rate limit (provider not recorded)'
    : usageLimitName({ ...item, provider: item.provider });

/** What an item a run holds says first, before how to act on it. */
export function heldItemLead(item: RunAttentionQueueItem): string {
  switch (item.kind) {
    case 'ask':
      return `${item.run.node}: ${briefLine(item.message)}`;
    case 'usage_limit':
      return `${item.run.node}: ${usageLimitItemName(item)} reached; tries again by itself at ${item.resetAt}`;
    case 'stalled':
      return stalledLines(item)[0] ?? '';
    case 'owner_elsewhere':
      return ownerElsewhereLines(item)[0] ?? '';
    case 'unreadable':
      return unreadableLead(item);
    case 'stopping':
      return `stopping since ${item.stopRequested.at}; its executor records it cancelled, nobody has to act`;
    case 'owner_lost': {
      // It still holds what it took: its item, and the slot of a resource it runs under.
      const holding = item.item === undefined ? '' : `, holding item ${item.item.key}`;
      return `${ownerLostReason({ ...item, status: item.observedStatus })}${holding}`;
    }
  }
}

/** Any queue item in one line, for a list that names it by its ref: what it says first. */
export const attentionItemBrief = (item: AttentionQueueItem): string =>
  briefLine(isHeldByRun(item) ? heldItemLead(item) : (attentionItemWithoutRunLines(item)[0] ?? ''));
