/**
 * How `item order`, `item title-set`, `item priority-set`, `item priority-list`,
 * `item priority-withdraw`, `item get` and `item list` read as CLI text. The commands themselves are the operator table's (`./operator-operations`).
 *
 * `item list` prints the states read, each listed item as its state, key and title over its
 * priority, the run it stands at, its pull request and what it waits on, then how many items of
 * the project stand in each state.
 */
import type { itemGetOperationEntries } from '@archon/core/operations/item-get-operation';
import type { itemListOperationEntries } from '@archon/core/operations/item-list-operations';
import type { itemOperationEntries } from '@archon/core/operations/item-operations';
import { drainedHosts } from '@archon/core/workflows/trigger-host';
import type { ItemListEntry, ItemWaitsOn } from '@archon/workflows/item-list';
import { describeHoldScope } from '@archon/workflows/schemas/hold';
import { waitAboutText } from '@archon/workflows/schemas/item-wait';
import { projectLabel } from '@archon/workflows/schemas/registered-project';
import { inspectStartCommand, startText } from '@archon/workflows/start-commands';
import type { OperationText } from './operator-operations';
import { attentionItemLines } from './workflow-attention-text';
import {
  itemReadLines,
  minute,
  openConditionText,
  prioritySourceText,
  pullRequestText,
} from './workflow-item-text';

type ItemEntries = typeof itemOperationEntries &
  typeof itemGetOperationEntries &
  typeof itemListOperationEntries;

const START_WAITS_FOR: Record<NonNullable<StartWait['waitsFor']>, string> = {
  checkout: 'its checkout',
  resource: 'a slot on its resource',
  item: 'another run on the item',
  install_hold: 'the install hold',
  hold: 'a hold',
  run_limit: 'the run limit',
  items_limit: 'the items limit',
};
type StartWait = Extract<ItemWaitsOn, { on: 'start' }>;

/** A start on the item that has not begun, and what it is known to wait for. */
function waitingStartText(start: StartWait): string {
  const { state, id, workflow, ahead, waitsFor, itemsLimit } = start;
  const behind = ahead === undefined || ahead === 0 ? '' : `, ${String(ahead)} ahead`;
  const on = waitsFor === undefined ? '' : `, waits for ${START_WAITS_FOR[waitsFor]}`;
  const number =
    itemsLimit === undefined
      ? ''
      : ` (${String(itemsLimit.inWork)} of ${String(itemsLimit.limit)} items in work)`;
  return `${state} start of ${workflow ?? '(workflow unreadable)'} ${id}${behind}${on}${number}`;
}

/** One thing an item waits on, with the ref or id a next command takes. */
function waitsOnText(wait: ItemWaitsOn): string {
  // Attention also lists what stopped or failed, which is a decision to make, not a wait.
  return wait.on === 'attention'
    ? `attention ${wait.ref}: ${wait.text}`
    : `waits on ${awaitedText(wait)}`;
}

function awaitedText(wait: Exclude<ItemWaitsOn, { on: 'attention' }>): string {
  switch (wait.on) {
    case 'event': {
      const subject =
        wait.subject === null ? '' : ` on ${wait.subject.kind} ${String(wait.subject.number)}`;
      return `event '${wait.event}' about ${waitAboutText(wait.about)}${subject}, ${wait.overdue ? 'overdue since' : 'due'} ${minute(wait.deadline)}`;
    }
    case 'item':
      return `item ${wait.item.key}, which is open`;
    case 'start':
      return waitingStartText(wait);
    case 'hold':
      return wait.until === null
        ? `the hold on ${describeHoldScope(wait.target)} (${wait.id})`
        : openConditionText(wait, wait.until);
    case 'time':
      return `${minute(wait.until)}, when run ${wait.runId} continues`;
    case 'signal':
      return `signal '${wait.event}' ${wait.ref}, until ${minute(wait.until)}`;
    case 'sub_runs':
      return `${String(wait.count)} sub-run(s) of run ${wait.runId}`;
    case 'resume':
      return `an operator to resume run ${wait.runId}`;
  }
}

const itemText = ({ key, title }: ItemListEntry['item']): string =>
  title == null ? key : `${key}: ${title}`;

/** An item in the list: its state, then its priority, run, pull request and what it waits on. */
function entryLines(entry: ItemListEntry): string[] {
  const { item, priority, standing, run, pullRequest, waitsOn, degraded } = entry;
  const lines = [`${standing.state.padEnd(7)}  ${itemText(item)}`];
  if (priority !== null) lines.push(`  priority (${prioritySourceText(priority)})`);
  if (run !== null) {
    const outcome = run.outcome === null ? '' : ` (${run.outcome})`;
    const at = run.completedAt ?? run.startedAt;
    lines.push(
      `  run ${run.id}  ${run.workflow}  ${run.status}${outcome}, ${run.completedAt === null ? 'started' : 'ended'} ${minute(at)}`
    );
  }
  if (pullRequest !== null) lines.push(`  pull request ${pullRequestText(pullRequest)}`);
  lines.push(...waitsOn.map(wait => `  ${waitsOnText(wait)}`));
  if (degraded.length > 0)
    lines.push(
      `  ${String(degraded.length)} run(s) could not be read: ${degraded.map(({ runId }) => runId).join(', ')}`
    );
  return lines;
}

export const ITEM_OPERATION_TEXT: {
  [Name in keyof ItemEntries]: OperationText<ItemEntries[Name]>;
} = {
  itemOrder: {
    text: async ({ startId, receiptId, project, item, workflowName, status, runId, start }) => {
      const hostId = start.bindings[0]?.hostId;
      const stands =
        status === 'admitted'
          ? `Run ${runId ?? ''} is admitted; watch it with \`archon workflow get ${runId ?? ''}\`.`
          : status === 'queued'
            ? `Its start ${runId ?? ''} is queued; see what it waits for with \`${inspectStartCommand({ startId, receiptId })}\`.`
            : `Its start is not prepared yet: the next drain of host ${hostId ?? 'its binding names'} prepares it.`;
      return [
        `Ordered item ${item.key} in project ${project.name}: ${workflowName}.`,
        stands,
        `Recorded as ${startText({ startId, receiptId })}.`,
      ].join('\n');
    },
  },
  itemTitleSet: {
    text: async ({ item }) => `Item ${item.key} is titled: ${item.title ?? ''}`,
  },
  itemPrioritySet: {
    text: async ({ item, priority }) =>
      `Item ${item.key} has priority (${prioritySourceText(priority)}).`,
  },
  itemPriorityWithdraw: {
    text: async ({ item, priority }) =>
      priority === null
        ? `Item ${item.key} has no priority.`
        : // Its own flag is gone, but a work order it is part_of still gives it priority.
          `Item ${item.key} is still priority through ${priority.inheritedFrom.map(order => order.key).join(', ')}; withdraw it there.`,
  },
  itemGet: {
    text: async (read, store) => itemReadLines(read, await drainedHosts(store)).join('\n'),
    refusal: refusal =>
      [
        `Error: ${refusal.message}`,
        ...(refusal.code === 'unknown_item'
          ? refusal.refused.flatMap(start => attentionItemLines(start, 'brief'))
          : []),
      ].join('\n'),
  },
  itemList: {
    text: async ({ states, items, totals }) => {
      const lines = [`Items standing ${states.join(', ')}:`];
      if (items.length === 0) lines.push('  none');
      for (const entry of items) lines.push('', ...entryLines(entry));
      const counts = Object.entries(totals)
        .filter(([, count]) => count > 0)
        .map(([state, count]) => `${state} ${String(count)}`);
      lines.push('', `In the project: ${counts.length === 0 ? 'no items' : counts.join(', ')}`);
      return lines.join('\n');
    },
  },
  itemPriorityList: {
    text: async ({ items }) =>
      items.length === 0
        ? 'No open item has its own priority.'
        : items
            .map(
              ({ item, project, standing }, index) =>
                `${String(index + 1)}. ${itemText(item)}  (${projectLabel(item.projectKey, project)}, ${standing.state})`
            )
            .join('\n'),
  },
};
