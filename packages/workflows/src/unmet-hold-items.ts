/**
 * The `unmet_hold` attention item: a condition on an item (`archon hold set
 * --until-item|--until-pull-request`) that would wait for good unless someone acts, because it
 * can no longer be met or Archon cannot read the pull request (`listUnmetHolds`). It is judged on
 * each listing and stored nowhere, so it closes by itself once the condition can be met again, is
 * met, or is withdrawn. This module turns the holds into items and says what
 * each one needs.
 */
import { unmetHoldRef } from './attention-item-refs';
import {
  itemProject,
  withPriority,
  type AttentionQueueItem,
  type UnmetHoldQueueItem,
} from './attention-queue';
import { spellWorkflowCommand, CLI_WORKFLOW_SURFACE } from './deps';
import { endItemCommand } from './item-end-command';
import {
  describeAwaited,
  withdrawHoldCommand,
  type HoldUntil,
  type UnmetHold,
} from './schemas/hold';
import type { IWorkflowStore } from './store';
import { readMemberState, type WorkOrderStore } from './work-order';
import { shellWord } from '@archon/paths/shell-word';

/** The store reads an unmet condition's queue item needs. */
export type UnmetHoldItemStore = Pick<
  IWorkflowStore,
  'listUnmetHolds' | 'getItemPriority' | 'getProjectByKey'
> &
  WorkOrderStore;

/**
 * The conditions that need a person, as queue items for
 * `AttentionQueueSource.itemsWithoutRun`, but for one on an item that is closed itself
 * (`readMemberState`), where nothing more is waited for. A held work order with an open part
 * stays listed.
 */
export async function unmetHoldItems(store: UnmetHoldItemStore): Promise<UnmetHoldQueueItem[]> {
  const items: UnmetHoldQueueItem[] = [];
  for (const { until, ...hold } of await store.listUnmetHolds()) {
    if (until === null || until.kind === 'unreadable' || hold.target.scope !== 'item') continue;
    const { item } = hold.target;
    const state = await readMemberState(store, item);
    if (state !== 'open' && state !== 'unknown') continue;
    items.push({
      kind: 'unmet_hold',
      ref: unmetHoldRef(hold.id),
      project: await itemProject(store, item),
      item,
      priority: (await withPriority(store, item)).priority,
      revision: 1,
      labels: {},
      pausedAt: hold.setAt,
      hold,
      until: withoutRead(until),
      why: until.read.why,
    });
  }
  return items;
}

/** What is waited for without its read, whose time changes on every read. */
function withoutRead(until: Exclude<HoldUntil, { kind: 'unreadable' }>): UnmetHold['until'] {
  return until.kind === 'item_landed'
    ? { kind: until.kind, item: until.item }
    : { kind: until.kind, pullRequest: until.pullRequest };
}

/** What the held item waits for and why that needs someone, then each way on. */
export function unmetHoldLines(
  item: Extract<AttentionQueueItem, { kind: 'unmet_hold' }>
): string[] {
  const { hold, until, why } = item;
  const held = item.item;
  const reason = hold.reason === null ? '' : `: ${hold.reason}`;
  // Why it needs someone comes in words only, in the first line, so each way on names the case
  // it is for and leaves an item's key open.
  const inProject = `--project ${shellWord(item.project?.codebaseId ?? held.projectKey)}`;
  const spell = (command: string): string => spellWorkflowCommand(CLI_WORKFLOW_SURFACE, command);
  return [
    `item ${held.key} waits for ${describeAwaited(until)}, and that needs someone: ${why}`,
    `set by ${hold.setBy} at ${hold.setAt}${reason}`,
    `start its work now, without waiting: ${withdrawHoldCommand(hold)}`,
    ...(until.kind === 'item_landed'
      ? [
          `or, when the first line names an item that ended, keep waiting and start work on that one again: ${spell(`run --workflow <workflow> ${inProject} --item <the item that ended>`)}`,
        ]
      : [
          'or, when the pull request was closed, keep waiting and reopen it: its merge then starts the work',
        ]),
    'or, when a pull request could not be read, keep waiting and repair what the first line says: Archon reads it again by itself, at most 15 minutes later',
    `or, when it names items that wait on each other, keep waiting and end one of the other waits: a link with archon link withdraw --link <id> (${spell('runs --item <key>')}, run in the project's directory, lists an item's links), or another condition with archon hold withdraw ${inProject} --item <key> --set-id <id> (archon hold list shows each set id)`,
    `or, when nothing more will happen on ${held.key}, end it, or each open part when it is a work order: ${endItemCommand(held, item.project)}`,
  ];
}
