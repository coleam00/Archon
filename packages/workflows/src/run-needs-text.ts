/**
 * What a run needs, in words: the one place that says it. `queuedItemLines` is what an item a
 * run holds says in attention, and `runNeedLines` is what a view of one run prints: `workflow get`, `status` and
 * `wait`, a followed or paused `workflow run`, and the chat prompt.
 */
import { heldItemLead } from './attention-brief';
import type { RunAttentionQueueItem } from './attention-queue';
import { usageLimitName } from './attention-queue-item';
import {
  capitalize,
  operatorPauseLines,
  stallActionsLine,
  stalledFactLines,
  stalledLines,
} from './attention-text';
import { limitCredentialLines } from './credential-switch';
import {
  CLI_WORKFLOW_SURFACE,
  spellRunCommand,
  spellWorkflowCommand,
  type WorkflowCommandSurface,
} from './deps';
import { givenUpAttention } from './given-up-attention';
import { oneLine } from './one-line';
import { blockedParentLines, ownerElsewhereLines } from './owner-elsewhere-text';
import { ownerLostMovesText, ownerLostReason } from './owner-lost-text';
import { pauseAnswer, pauseAnswerLines, queueItemPause } from './pause-answer';
import type { RunNeeds } from './run-needs';
import { readChildBlock } from './schemas/child-block';
import { operatorPause } from './schemas/operator-pause';
import { readContinuationGiveUp } from './schemas/continuation-give-up';
import { runStopRequest } from './schemas/run-stop-request';
import { runAttention, type WorkflowRun } from './schemas/workflow-run';
import { moveLine, unreadableLead, unreadableRunMoves } from './stuck-run';

type HeldItem<Kind extends RunAttentionQueueItem['kind']> = Extract<
  RunAttentionQueueItem,
  { kind: Kind }
>;

/**
 * What an item a run holds says in the attention list and its single read, under a heading that
 * names the run, with commands for the CLI. `brief` cuts a question to its first line and points at
 * the rest.
 */
export function queuedItemLines(item: RunAttentionQueueItem, detail: 'brief' | 'full'): string[] {
  switch (item.kind) {
    case 'ask':
      return queuedAskLines(item, detail);
    case 'usage_limit':
      return [heldItemLead(item), ...limitSwitchLines(item), limitMovesLine(item)];
    case 'stalled':
      return stalledLines(item);
    case 'owner_elsewhere':
      return ownerElsewhereLines(item);
    case 'unreadable':
      return [heldItemLead(item), ...(item.moves ?? []).map(moveLine)];
    case 'stopping':
      return [heldItemLead(item)];
    case 'owner_lost':
      return [heldItemLead(item), lossMovesText(item, CLI_WORKFLOW_SURFACE)];
  }
}

/** What an item says in a view of `run`, which holds it, with commands spelled for `surface`. */
function viewedItemLines(
  item: RunAttentionQueueItem,
  run: WorkflowRun,
  surface: WorkflowCommandSurface
): string[] {
  switch (item.kind) {
    case 'ask':
      return viewedAskLines(item, surface);
    case 'usage_limit':
      return viewedLimitLines(item, surface);
    case 'stalled':
      // What to do about them is said once, under all of them (`itemsLines`).
      return stalledFactLines(item);
    case 'owner_elsewhere':
      return ownerElsewhereLines(item);
    case 'unreadable':
      return viewedUnreadableLines(surface, run, {
        ...item,
        detail: givenUpDetail(item, run, surface) ?? item.detail,
      });
    case 'stopping':
      return [capitalize(heldItemLead(item))];
    case 'owner_lost':
      return [viewedLossText(item, run), lossMovesText(item, surface)];
  }
}

const lossMovesText = (item: HeldItem<'owner_lost'>, surface: WorkflowCommandSurface): string =>
  ownerLostMovesText(
    {
      id: item.run.id,
      status: item.observedStatus,
      stopRequested: item.stopRequested,
      start: item.start,
    },
    surface
  );

/** A question with every way to answer it by its ref, which names the occurrence the reader saw. */
function queuedAskLines(item: HeldItem<'ask'>, detail: 'brief' | 'full'): string[] {
  const pause = queueItemPause(item);
  const answers = pauseAnswerLines(CLI_WORKFLOW_SURFACE, pause);
  return detail === 'full'
    ? [`${item.run.node}: ${item.message}`, ...answers]
    : [
        heldItemLead(item),
        ...answers,
        `full question: ${pauseAnswer(CLI_WORKFLOW_SURFACE, pause).see}`,
      ];
}

const viewedAskLines = (item: HeldItem<'ask'>, surface: WorkflowCommandSurface): string[] => [
  `Needs attention: ${oneLine(item.message)}`,
  ...pauseAnswerLines(surface, queueItemPause(item)),
  `Abandon: \`${spellRunCommand(surface, 'abandon', item.run.id)}\``,
];

/** How to move off the credential that ran out, when the failure recorded one. */
export const limitSwitchLines = (item: HeldItem<'usage_limit'>): string[] =>
  limitCredentialLines(item.credential, 'it goes again on the next wake pass');

/** What an operator may do instead of waiting for the reset, in the attention list. */
export const limitMovesLine = ({ run }: HeldItem<'usage_limit'>): string =>
  `retry sooner: ${spellRunCommand(CLI_WORKFLOW_SURFACE, 'resume', run.id)}, or stop it: ${spellRunCommand(CLI_WORKFLOW_SURFACE, 'abandon', run.id)}`;

function viewedLimitLines(
  item: HeldItem<'usage_limit'>,
  surface: WorkflowCommandSurface
): string[] {
  const { provider, credential, run, resetAt } = item;
  const limit =
    provider === undefined
      ? 'a provider usage or rate limit'
      : `the ${usageLimitName({ provider, credential })}`;
  return [
    `Waiting out ${limit} at '${run.node}'; tries again by itself at ${resetAt}`,
    ...limitSwitchLines(item),
    `Retry sooner: \`${spellRunCommand(surface, 'resume', run.id)}\``,
    `Stop it: \`${spellRunCommand(surface, 'abandon', run.id)}\``,
  ];
}

/**
 * The detail of a host's give-up with its commands spelled for the view; an item's are the CLI's.
 * A gone checkout's names the CLI's on every surface, so the item's own stands.
 */
const givenUpDetail = (
  item: HeldItem<'unreadable'>,
  run: WorkflowRun,
  surface: WorkflowCommandSurface
): string | undefined =>
  item.reason === 'continuation_given_up' &&
  readContinuationGiveUp(run.metadata)?.reason !== 'checkout_gone'
    ? givenUpAttention(run, undefined, surface)?.detail
    : undefined;

/** Why `run` cannot go on by itself, then each move open on it as `surface` spells it. */
function viewedUnreadableLines(
  surface: WorkflowCommandSurface,
  run: WorkflowRun,
  { reason, detail, moves = [] }: Pick<HeldItem<'unreadable'>, 'reason' | 'detail' | 'moves'>
): string[] {
  return [
    unreadableLead({ reason, detail }),
    ...moves.map(({ action, command }) =>
      moveLine({
        action,
        // Executing a start names the start, and only a terminal does it.
        command: action === 'execute' ? command : spellRunCommand(surface, action, run.id),
      })
    ),
  ];
}

function viewedLossText(item: HeldItem<'owner_lost'>, run: WorkflowRun): string {
  if (item.start !== undefined || item.observedStatus === 'pending')
    return `${capitalize(ownerLostReason({ ...item, status: item.observedStatus }))}.`;
  const block = readChildBlock(run);
  const state = capitalize(item.observedStatus) + (block ? ` at '${block.nodeId}'` : '');
  return `${state}, but its owner is gone.`;
}

/** What differs between the views of a run. */
export interface RunNeedsView {
  /**
   * Whether a run waiting on sub-runs names each one (`always`), or only when one of them may
   * need someone on another host (`when_quiet`), for a view that lists them or may not grow.
   */
  subRuns: 'always' | 'when_quiet';
  /** The view already says that the owner is gone and what moves the run on. */
  ownerLostSaid?: boolean;
}

/**
 * What `run` needs and how to act on it, one line each, with commands spelled for `surface`. Empty
 * when it needs nothing. Where an item says what the run needs, nothing else here does: a resume
 * its pause would offer may be refused. A stall's next steps are CLI-spelled on every surface:
 * `logs` exists only in the CLI, and chat reaches `end-turn` only as a tool.
 */
export function runNeedLines(
  surface: WorkflowCommandSurface,
  run: WorkflowRun,
  needs: RunNeeds,
  { subRuns, ownerLostSaid = false }: RunNeedsView
): string[] {
  const isStopping = runStopRequest(run) !== undefined;
  const items = ownerLostSaid
    ? needs.items.filter(item => item.kind !== 'owner_lost')
    : needs.items;
  return [
    ...(isStopping ? [] : operatorPauseLines(run)),
    ...itemsLines(surface, run, items),
    ...(isStopping || needs.items.length > 0 ? [] : unlistedLines(surface, run, needs, subRuns)),
    ...(needs.unread?.what === 'attention'
      ? [`Attention could not be read in full${seeLogs(surface)}`]
      : []),
  ];
}

/** Where the cause is: a command prints it beside its answer, any other surface has it in the log. */
const seeLogs = (surface: WorkflowCommandSurface): string =>
  surface === CLI_WORKFLOW_SURFACE ? '' : ' — see logs';

function itemsLines(
  surface: WorkflowCommandSurface,
  run: WorkflowRun,
  items: readonly RunAttentionQueueItem[]
): string[] {
  const lines = items.flatMap(item => viewedItemLines(item, run, surface));
  // Only a running run holds stalls, and then nothing else.
  return items.some(item => item.kind === 'stalled')
    ? [
        'Tool calls need attention; work remains running.',
        ...lines,
        `Inspect: \`${spellWorkflowCommand(CLI_WORKFLOW_SURFACE, `logs ${run.id}`)}\``,
        capitalize(stallActionsLine(run.id)),
      ]
    : lines;
}

/** What a view says of a run that holds no item: attention does not list any of these. */
function unlistedLines(
  surface: WorkflowCommandSurface,
  run: WorkflowRun,
  { subRuns, unread }: RunNeeds,
  list: RunNeedsView['subRuns']
): string[] {
  if (operatorPause(run)?.state === 'paused')
    return [`Resume: \`${spellRunCommand(surface, 'resume', run.id)}\``];
  const block = readChildBlock(run);
  if (block !== undefined) {
    // Without them nobody knows that the run continues by itself.
    if (unread !== undefined)
      return unread.what === 'sub_runs' ? [`Sub-run facts unavailable${seeLogs(surface)}`] : [];
    return blockedParentLines(block, subRuns, list);
  }
  // A running run whose record of stalled calls does not read: nothing proves it stalled.
  const attention = runAttention(run);
  return attention?.kind === 'unreadable'
    ? viewedUnreadableLines(surface, run, {
        ...attention,
        moves: unreadableRunMoves(run, attention.reason),
      })
    : [];
}
