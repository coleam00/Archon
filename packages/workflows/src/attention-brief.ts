/**
 * What an attention queue item says first, on one line: the lead the CLI's list and single read
 * print over how to act on it (`attention-text.ts`), and all a list of items says of it beside
 * its ref (`item-list.ts`).
 */
import {
  isHeldByRun,
  type AttentionQueueItem,
  type RunAttentionQueueItem,
} from './attention-queue';
import { usageLimitName } from './attention-queue-item';
import { attentionItemWithoutRunLines, stalledLines, unreadableRunLines } from './attention-text';
import { CLI_WORKFLOW_SURFACE } from './deps';
import { ownerElsewhereLines } from './owner-elsewhere-text';

const BRIEF_LENGTH = 200;

/** The first line of a message that says anything, cut to a length a block can carry. */
export function briefLine(message: string): string {
  const line = message.split('\n').find(candidate => candidate.trim() !== '') ?? '';
  const text = line.trim();
  return text.length > BRIEF_LENGTH ? `${text.slice(0, BRIEF_LENGTH - 1)}…` : text;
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
      return unreadableRunLines(CLI_WORKFLOW_SURFACE, { ...item, runId: item.run.id })[0] ?? '';
    case 'stopping':
      return `stopping since ${item.stopRequested.at}; its executor records it cancelled, nobody has to act`;
    case 'owner_lost': {
      // It still holds what it took: its item, and the slot of a resource it runs under.
      const holding = item.item === undefined ? '' : `, holding item ${item.item.key}`;
      if (item.start !== undefined)
        return `admitted but not started, and no process runs it${holding}`;
      // The executor that would record the cancel is gone: only abandon ends the run.
      if (item.stopRequested !== undefined)
        return `stop requested at ${item.stopRequested.at}, but no live owner carries it out${holding}`;
      return item.observedStatus === 'pending'
        ? `never started, and the process that made it is gone${holding}`
        : `${item.observedStatus} but its owner is gone${holding}`;
    }
  }
}

/** Any queue item in one line, for a list that names it by its ref: what it says first. */
export const attentionItemBrief = (item: AttentionQueueItem): string =>
  briefLine(isHeldByRun(item) ? heldItemLead(item) : (attentionItemWithoutRunLines(item)[0] ?? ''));
