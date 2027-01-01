/**
 * The `unmet_hold` attention item: a condition on an item (`archon hold set
 * --until-item|--until-pull-request`) that would wait for good unless someone acts, because it
 * can no longer be met or Archon cannot read the pull request (`listUnmetHolds`). It is judged on
 * each listing and stored nowhere, so it closes by itself once the condition can be met again, is
 * met, or is withdrawn. This module turns the holds into items and says what each one needs: the
 * remedy of its cause and no other.
 */
import { unmetHoldRef } from './attention-item-refs';
import { itemProject, withPriority, type UnmetHoldQueueItem } from './attention-queue';
import { getItemCommand } from './item-get-command';
import { spellWorkflowCommand, CLI_WORKFLOW_SURFACE } from './deps';
import {
  describeAwaited,
  withdrawHoldCommand,
  type HoldUntil,
  type UnmetHold,
} from './schemas/hold';
import { projectFlag } from './schemas/registered-project';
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
 * stays listed. With `itemId`, those on that item.
 */
export async function unmetHoldItems(
  store: UnmetHoldItemStore,
  itemId?: string
): Promise<UnmetHoldQueueItem[]> {
  const items: UnmetHoldQueueItem[] = [];
  for (const { hold: unmet, cause } of await store.listUnmetHolds(itemId)) {
    const { until, ...hold } = unmet;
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
      cause,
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

/** What the held item waits for and why that needs someone, then what to do about that cause. */
export function unmetHoldLines(item: UnmetHoldQueueItem): string[] {
  const { hold, until, why } = item;
  const reason = hold.reason === null ? '' : `: ${hold.reason}`;
  return [
    `item ${item.item.key} waits for ${describeAwaited(until)}, and that needs someone: ${why}`,
    `set by ${hold.setBy} at ${hold.setAt}${reason}`,
    ...remedyLines(item),
  ];
}

/**
 * What repairs the cause, then the way out for when it cannot be repaired. Withdrawing starts the
 * held work, so where the wait itself may be a mistake, the correction comes before it.
 */
function remedyLines({ item, project, hold, cause }: UnmetHoldQueueItem): string[] {
  const inProject = projectFlag({ item, project });
  const spell = (command: string): string => spellWorkflowCommand(CLI_WORKFLOW_SURFACE, command);
  const stopWaiting = `stop waiting, which starts the held work: ${withdrawHoldCommand(hold)}`;
  switch (cause.kind) {
    case 'item_ended':
      return [
        `start work on ${cause.item.key} again: ${spell(`run --workflow <workflow> ${inProject} --item ${shellWord(cause.item.key)}`)}`,
        `if it will not land, ${stopWaiting}`,
      ];
    case 'pull_request_closed':
      return [
        'reopen the pull request: its merge then starts the held work',
        `if it will not merge, ${stopWaiting}`,
      ];
    case 'pull_request_unreadable':
      return [
        "repair what the first line says, and check the URL and that the project's credential can see the repository: Archon reads the pull request again by itself, at most 15 minutes later",
        ...(cause.item === null
          ? [
              `if the URL is wrong, hold the item on the right one before you withdraw this hold: archon hold set ${inProject} --item ${shellWord(item.key)} --until-pull-request <url>`,
              `if the pull request is wrong or gone, ${stopWaiting}`,
            ]
          : [
              `if the URL is the wrong change of ${cause.item.key}, record the right one: archon item change-record ${inProject} --item ${shellWord(cause.item.key)} --change <url>`,
              `if ${cause.item.key} has no pull request to wait for any more, ${stopWaiting}`,
            ]),
      ];
    case 'waits_on_each_other':
      return [
        `end one of the waits the first line names. This one: ${withdrawHoldCommand(hold)}`,
        `another hold: archon hold withdraw ${inProject} --item <key> --set-id <id> (archon hold list shows each set id)`,
        `a link: archon link withdraw --link <id>; itemGet lists an item's links with their ids (on the CLI: \`${getItemCommand({ item: { projectKey: item.projectKey }, project })}\`)`,
      ];
  }
}
