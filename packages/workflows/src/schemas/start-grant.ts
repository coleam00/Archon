/**
 * An operator's grant of one more start past the start limit that refused a start
 * (`archon start retry --grant`), and what it needs: a refusal that still stops its item
 * (`RefusalStanding`, which the SQL store's `refusalStanding` decides).
 */
import { startText, type StartName } from '../start-commands';
import type { ItemAct } from './item-act';
import type { ItemEndBlocker } from './item-end';
import type { SourceReceiptAcceptance } from './resource-start';
import type { WorkflowItem } from './workflow-run';

/**
 * Why `acceptGrantedRetry` wrote nothing: the refusal was already retried (`retried`, naming
 * that retry's start), or an operator's grant of
 * its retry chain was already used (`used`). The write rolled back.
 */
export class StartGrantRefusedError extends Error {
  constructor(readonly refused: { kind: 'retried'; retry: StartName } | { kind: 'used' }) {
    super(
      refused.kind === 'retried'
        ? `This refusal was already retried as ${startText(refused.retry)}; grant that one if it was refused again.`
        : 'A grant of one more start past this limit was already used by this refusal or a retry of it.'
    );
    this.name = 'StartGrantRefusedError';
  }
}

/**
 * Whether a refused start still stops its item, as the SQL store's `refusalStanding` decides.
 * `outstanding`: nothing on the item has answered it. `replaced`: later work ended it, which its
 * record says, and names that run or start. `moved_on`: a step it did not see started
 * on the item, or a run it saw was resumed, and no end was recorded. `held`: something on the item is active or waiting,
 * as an end is refused on, a run or queued start of its own workflow, observing ones included,
 * or an item it depends on that is open or has a live step (`dependencyHold`). `ended`: an end
 * holds on the item. A start still in preparation holds nothing: which project its checkout is
 * in is read from the filesystem, outside any transaction, so the refusal stands until the
 * start is queued or runs.
 */
export type RefusalStanding =
  | { state: 'replaced'; by: string }
  | { state: 'moved_on'; runId: string }
  /** `laterRun`: a later run on the item that did not answer the start, as an event made it. */
  | (OpenRefusalStanding & { laterRun?: string });

/** Where a refused start stands that no later work answered. */
export type OpenRefusalStanding =
  | { state: 'outstanding' }
  | {
      state: 'held';
      blocker:
        | ItemEndBlocker
        | { kind: 'same_workflow_run'; runId: string; status: string }
        | { kind: 'same_workflow_queued'; requestId: string }
        | { kind: 'depends_on'; item: WorkflowItem };
    }
  | { state: 'ended'; endId: string };

/** Why a refused start no longer stops item `itemKey`, in words, for a standing that is not `outstanding`. */
export function refusalStandingText(
  standing: Exclude<RefusalStanding, { state: 'outstanding' }>,
  itemKey: string
): string {
  switch (standing.state) {
    case 'replaced':
      return `later work on item '${itemKey}' replaced it: ${standing.by}`;
    case 'moved_on':
      return `item '${itemKey}' moved on since the refusal: run ${standing.runId} started there`;
    case 'ended':
      return `an end holds on item '${itemKey}' (end ${standing.endId})`;
    case 'held':
      return `item '${itemKey}' is held: ${heldBlockerText(standing.blocker)}`;
  }
}

function heldBlockerText(blocker: Extract<RefusalStanding, { state: 'held' }>['blocker']): string {
  switch (blocker.kind) {
    case 'same_workflow_run':
      return `run ${blocker.runId} of the same workflow is ${blocker.status}`;
    case 'same_workflow_queued':
      return `start ${blocker.requestId} of the same workflow is queued`;
    case 'depends_on':
      return `item '${blocker.item.key}' it depends on is open or has a live step`;
    case 'run':
      return `run ${blocker.runId} on it is ${blocker.status}`;
    case 'queued_start':
      return `start ${blocker.requestId} on it is queued`;
    case 'open_ask':
      return `ask ${blocker.ref} on it is open`;
    case 'open_wait':
      return `run ${blocker.runId} left an open wait on it`;
  }
}

/**
 * An operator's grant of one more start to a retry of a start refused at its start limit:
 * the item, the limit it lets the retry past, and who granted it.
 */
export interface StartGrant {
  itemId: string;
  limitName: string;
  act: ItemAct;
}

/** Granting a refused start one more start past its limit (`IResourceStartStore`). */
export interface IStartGrantStore {
  /**
   * Record the retry `input` (its receipt `retries` the refusal) with `grant`, in one write:
   * one grant per refusal, its retry chain followed to the first receipt, which admission of
   * that retry alone uses. A replay of a recorded retry, or a refusal whose grant was used,
   * throws `StartGrantRefusedError` and writes nothing. A store without items has no limits.
   */
  acceptGrantedRetry(
    input: SourceReceiptAcceptance,
    grant: StartGrant
  ): Promise<{ receiptId: string }>;
  /**
   * Where the refusal of binding `bindingId` on receipt `receiptId` stands on its item
   * (`refusalStanding`), placed as `listRefusedStarts` places it, with its item; null when no
   * refusal is recorded so, it names no item, or its item does not resolve. A project lookup that
   * fails throws, so a failure never reads as "on no item". A store without items returns null.
   */
  refusedStartStanding(
    receiptId: string,
    bindingId: string
  ): Promise<{
    item: { id: string; projectKey: string; key: string };
    standing: RefusalStanding;
  } | null>;
}
