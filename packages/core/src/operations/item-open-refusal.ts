/**
 * What an order says when it is refused for an item already in work (`itemInWork`): where the
 * item stands with the command that shows it, and what frees it. What frees it follows from
 * what holds it, because an end does not always do: the store refuses one while a run, a queued
 * start, an ask or a wait on the item is live (`blockerOf`), it leaves a run with an unknown
 * outcome listed, and only its parts close a work order (`work-order.ts`). Every command names
 * its run, request or project, so it works from any directory.
 */
import { waitItemRef } from '@archon/workflows/attention-item-refs';
import type { AttentionQueueItem } from '@archon/workflows/attention-queue';
import { CLI_WORKFLOW_SURFACE, spellRunCommand } from '@archon/workflows/deps';
import { endItemCommand } from '@archon/workflows/item-end-command';
import type { WindowItem } from '@archon/workflows/item-read';
import { waitAboutText } from '@archon/workflows/schemas/item-wait';
import { LIVE_WORKFLOW_STATUSES } from '@archon/workflows/schemas/workflow-run';
import { shellWord } from '@archon/paths/shell-word';
import { inspectStartCommand, startText, withdrawCommand } from '@archon/workflows/start-commands';
import { operatorDeclarations } from './operator-declarations';

/** An item in work, as an order is refused for it. */
export interface OpenItem {
  /** Null when the waiting start's item has no record yet. */
  read: Pick<
    WindowItem,
    'standing' | 'runs' | 'queued' | 'questions' | 'waits' | 'workOrder'
  > | null;
  /** A start on the item that is not yet prepared. */
  waiting: { startId: string | null; receiptId: string; bindingId: string } | undefined;
}

/** The item an order names, the project it is in and a checkout of that project. */
interface OrderedItem {
  item: { projectKey: string; key: string };
  project: { id: string; name: string };
  cwd: string;
}

/** What is at work on an item, and what the operator does about it before the item can close. */
interface Hold {
  at: string;
  /** Absent when nothing is live, so the item can close now. */
  first?: string;
}

const onCli = (what: string, command: string): string => `${what} (on the CLI: \`${command}\`)`;

/** Whether an end closes what `question` lists. Everything else is settled in attention first. */
function endCloses(question: AttentionQueueItem): boolean {
  return (
    question.kind === 'refused_start' ||
    question.kind === 'run_failed' ||
    (question.kind === 'stopped' && question.failed?.outcomeUnknown === undefined)
  );
}

/** An item attention lists a question for; `live` is its run that has not ended, if any. */
function listedHold(
  { standing, questions }: NonNullable<OpenItem['read']>,
  project: OrderedItem['project'],
  live: string | undefined
): Hold {
  const at = onCli(
    `it is ${standing.state}, and attention lists it`,
    `archon workflow attention --project ${project.id}`
  );
  const settle = 'settle what attention lists for it';
  if (live !== undefined) return { at, first: `${settle} and let run ${live} finish` };
  return questions.every(endCloses) ? { at } : { at, first: settle };
}

function holdOn({ read, waiting }: OpenItem, { item, project, cwd }: OrderedItem): Hold {
  if (waiting !== undefined)
    return {
      at: onCli(`${startText(waiting)} waits to be prepared`, inspectStartCommand(waiting)),
      first: `let that start be prepared and its run finish, or withdraw it with ${onCli(operatorDeclarations.startWithdraw.name, withdrawCommand(waiting))}`,
    };
  const { state, runId } = read?.standing ?? { state: 'open', runId: null };
  const live = read?.runs.find(
    run => run.id === runId && LIVE_WORKFLOW_STATUSES.includes(run.status)
  );
  if (read && read.questions.length > 0) return listedHold(read, project, live?.id);
  if (live) {
    // Only an abandon ends a paused run.
    const [stop, verb] =
      live.status === 'paused'
        ? ([operatorDeclarations.runAbandon.name, 'abandon'] as const)
        : ([operatorDeclarations.runCancel.name, 'cancel'] as const);
    return {
      at: onCli(`run ${live.id} is ${live.status}`, `archon workflow get ${live.id}`),
      first: `let that run finish, or stop it with ${onCli(stop, spellRunCommand(CLI_WORKFLOW_SURFACE, verb, live.id))}`,
    };
  }
  const queued = read?.queued.find(start => start.movesItem);
  if (queued)
    return {
      at: onCli(
        `start ${queued.requestId} is queued`,
        inspectStartCommand({ startId: queued.requestId })
      ),
      first: `let that start run and finish, or withdraw it with ${onCli(operatorDeclarations.startWithdraw.name, withdrawCommand({ startId: queued.requestId }))}`,
    };
  const shown =
    runId === null
      ? `archon workflow runs --item ${shellWord(item.key)} --cwd ${shellWord(cwd)}`
      : `archon workflow runs --item-of ${runId}`;
  const wait = read?.waits[0];
  if (wait)
    return {
      at: onCli(`it waits for '${wait.event}' about ${waitAboutText(wait.about)}`, shown),
      first: `let that happen, or withdraw the wait with ${onCli(operatorDeclarations.attentionWithdraw.name, `archon workflow withdraw --ref ${waitItemRef(wait.runId)}`)}`,
    };
  return { at: onCli(`it is ${state}`, shown) };
}

/** What closes the item once nothing is live on it: its open parts, or an end when it has none. */
function closing({ read }: OpenItem, { item, project }: OrderedItem): string {
  const end = (of: OrderedItem['item']): string =>
    onCli(operatorDeclarations.itemEnd.name, endItemCommand(of, { codebaseId: project.id }));
  const order = read?.workOrder ?? null;
  if (order === null || order.state === 'done') return `end it with ${end(item)}`;
  const open = order.members.filter(({ state }) => state === 'open' || state === 'unknown');
  const [part] = open;
  // A link that does not read may join a part, so the work order stays open with none named.
  if (part === undefined) return 'repair its link that does not read, which may name an open part';
  const names = open.map(({ item: { key } }) => `'${key}'`).join(', ');
  return `merge or end each of its open parts, which alone close it: ${names}. End a part with ${end(part.item)}; one with parts of its own closes with those`;
}

/** Why the order of `ordered` is refused, and what to do before ordering it again. */
export function itemOpenMessage(ordered: OrderedItem, open: OpenItem): string {
  const { at, first } = holdOn(open, ordered);
  const close = closing(open, ordered);
  const steps =
    first === undefined ? close : `${first}. Then, if the item is still in work, ${close}`;
  return `Item '${ordered.item.key}' in project ${ordered.project.name} is already in work: ${at}. To order it again, first ${steps}.`;
}
