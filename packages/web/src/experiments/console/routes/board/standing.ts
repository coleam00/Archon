/**
 * How Rasmus's board reads an item's standing in the engine's own facts: its state's words and
 * tone, the run it stands at, and why it needs a decision. Shared by the board's card and its
 * column headings. Whether an item has open asks is not read here (`factory/lib/item-asks.ts`).
 */
import { itemStartWait, pendingStep, type StartWait } from '../../lib/start-wait';
import { runStatusLabel, statusLabel } from '../../lib/run-status';
import { CANNOT_CONTINUE_LABEL, itemRunState } from '../../primitives/run';
import type { ItemRead } from '../../skills/items';

export type Chip = ItemRead['standing']['state'] | 'needs_you' | 'preparing';

/** The states of an item that is on a stage: something runs, is queued or waits on it. */
export const MOVING = ['running', 'waiting', 'queued'] as const;

export const isMoving = (read: ItemRead): boolean =>
  (MOVING as readonly string[]).includes(read.standing.state);

/**
 * Each chip's words, in the order chips are counted on a stage heading, and its tone: the
 * state's colour as text on its soft background (Visual standard, rule 5). A card's label is
 * its item's state; `needs_you` is the words and tone where a surface says an item has open
 * asks (a column header's chip, a stage's item line, a work-order dot), soft like the others.
 */
export const CHIP: Record<Chip, { label: string; tone: string }> = {
  needs_you: { label: 'Needs you', tone: 'bg-[color:var(--warning-soft)] text-warning' },
  running: { label: 'Running', tone: 'bg-[color:var(--running-soft)] text-[color:var(--running)]' },
  waiting: { label: 'Waiting', tone: 'bg-surface-inset text-text-tertiary' },
  queued: { label: 'Queued', tone: 'bg-surface-inset text-text-tertiary' },
  preparing: { label: 'Preparing', tone: 'bg-surface-inset text-text-tertiary' },
  failed: { label: 'Failed', tone: 'bg-[color:var(--error-soft)] text-error' },
  stopped: { label: 'Stopped', tone: 'bg-[color:var(--error-soft)] text-error' },
  done: { label: 'Done', tone: 'bg-[color:var(--success-soft)] text-success' },
  resting: {
    label: 'At rest',
    tone: 'bg-surface-inset text-text-secondary ring-1 ring-inset ring-border',
  },
};

/**
 * The chip of the item's own state: the engine's standing, but Preparing for a queued item whose
 * only start is being prepared, so waits for nothing but that. A queued start that does not move
 * the item (an observer's, `movesItem`) does not count, as standing does not count it; nor does a
 * pending run that observes the item (`pendingStep`).
 */
export function stateChip(read: ItemRead): Exclude<Chip, 'needs_you'> {
  const { state } = read.standing;
  if (state !== 'queued' || read.preparing.length === 0) return state;
  const waits =
    read.queued.some(start => start.movesItem) ||
    read.held.length > 0 ||
    pendingStep(read) !== undefined;
  return waits ? state : 'preparing';
}

/** The run the engine says the item stands at. */
export function standingRun(read: ItemRead): ItemRead['runs'][number] | undefined {
  return read.runs.find(run => run.id === read.standing.runId);
}

/** What the console calls the state of an item's run (`runStatusLabel`). */
export const runLabel = (run: ItemRead['runs'][number]): string =>
  runStatusLabel(itemRunState(run));

/** That label when it says more than the run's stored status, for a line with its own words for a plain one. */
export function specificRunLabel(run: ItemRead['runs'][number] | undefined): string | undefined {
  if (run === undefined) return undefined;
  const label = runLabel(run);
  return label === statusLabel[run.status] ? undefined : label;
}

/**
 * How large the item's change is, as the newest of its runs that recorded a size measured it
 * when it ended: the change's own diff over its landing branch, as `archon workflow runs
 * --item` prints it. Undefined when no run recorded one. Runs are listed oldest first.
 */
export function changeSizeText(read: ItemRead): string | undefined {
  const size = [...read.runs].reverse().find(run => run.changeSize !== null)?.changeSize;
  if (size == null) return undefined;
  return `${size.files} file${size.files === 1 ? '' : 's'}, +${size.added} -${size.removed}`;
}

/**
 * The run of the item that is stalled, or the first of several. It can be a live sub-run of a
 * run that waits or lost its owner, so the item's state does not say whether it has one.
 */
export function stalledRunId(read: ItemRead): string | undefined {
  return read.questions.flatMap(question =>
    question.kind === 'stalled' ? [question.run.id] : []
  )[0];
}

/**
 * A workflow the pack no longer has whose runs still count, and the stage (by workflow name)
 * an item standing on one of its runs is placed at; null places it nowhere. The graph words'
 * `retired`, from each stage's `display.replaces` (`factory/lib/graph-view.ts`).
 */
export interface Retired {
  workflow: string;
  stage: string | null;
}

type StageNames = readonly { name: string; workflow: string }[];

/**
 * The retired workflow a run is, by its published name: `<the graph's stage name prefix><retired>`
 * (a run from an older build recorded no workflow name). Structural names, never prose.
 */
export function retiredRun(
  stages: StageNames,
  retired: readonly Retired[],
  runWorkflow: string
): Retired | undefined {
  for (const entry of retired)
    for (const stage of stages)
      if (stage.name.endsWith(`:${stage.workflow}`)) {
        const prefix = stage.name.slice(0, stage.name.length - stage.workflow.length);
        if (runWorkflow === `${prefix}${entry.workflow}`) return entry;
      }
  return undefined;
}

/**
 * The stage an item stands at: the workflow its run recorded in its pack, else the graph stage
 * whose published name the run carries (a run from an older build recorded no workflow name).
 * A run of a retired workflow stands at the stage `retired` maps it to, else at none. The
 * board's columns, its Set aside strip and the overview's flow all place by it.
 */
export function stageAt(
  read: ItemRead,
  stages: StageNames | undefined,
  retired: readonly Retired[] = []
): string | undefined {
  const run = standingRun(read);
  if (run === undefined) return undefined;
  const mapped = (entry: Retired | undefined): string | undefined => entry?.stage ?? undefined;
  if (run.pack !== null) {
    const recorded = run.pack.workflow;
    const old = retired.find(entry => entry.workflow === recorded);
    return old === undefined ? recorded : mapped(old);
  }
  const stage = stages?.find(entry => entry.name === run.workflow);
  if (stage !== undefined) return stage.workflow;
  return stages === undefined ? undefined : mapped(retiredRun(stages, retired, run.workflow));
}

/** The run a card or a row opens: the one the item stands at, else its newest. */
export function runToOpen(read: ItemRead): ItemRead['runs'][number] | undefined {
  return (
    standingRun(read) ??
    [...read.runs].sort((a, b) => Date.parse(b.startedAt) - Date.parse(a.startedAt))[0]
  );
}

/**
 * A failed or stopped item stays so until what attention lists for it closes, so an operator has
 * to decide. The engine says what closes each (`itemStandingSchema`).
 */
export const needsDecision = (read: ItemRead): boolean =>
  read.standing.state === 'failed' || read.standing.state === 'stopped';

/**
 * A run's outcome in words (`runOutcomeWords` in `factory/lib/item-card.ts`, by
 * `outcomeWords` in `factory/lib/graph-structure.ts`). It arrives as a callback, as `stageOf` does, because
 * `item-card.ts` imports this file.
 */
export type OutcomeWords = (
  run: Pick<ItemRead['runs'][number], 'workflow' | 'pack'>,
  outcome: string
) => string;

/**
 * Why the item needs a decision, in the engine's own facts: what failed, or how its run ended.
 * `stageOf` names the run's stage (`runStageName`, which words even a run no pack places) and
 * `outcomeOf` its outcome, so the reason prints neither a workflow id nor a raw outcome. A label
 * is a phrase of its own, so it sits in parentheses mid-sentence. A run whose state has a label of
 * its own (`specificRunLabel`) is named by it after a colon. Why a stop, a refused start, a
 * lost owner or a run nothing continues needs someone is the engine's own words for it (the
 * question's `cause`). A stop's summary is a sentence of its own after them.
 */
export function decisionReason(
  read: ItemRead,
  stageOf: (run: ItemRead['runs'][number]) => string,
  outcomeOf: OutcomeWords
): string {
  const run = standingRun(read);
  const stage = run === undefined ? 'A run' : stageOf(run);
  if (read.standing.state === 'failed') return stateWords(stage, run, 'failed');
  const gone = ownerGoneReason(read, stage);
  if (gone !== undefined) return gone;
  const [cannotContinue] = read.questions.flatMap(question =>
    question.kind === 'unreadable' && CANNOT_CONTINUE_LABEL[question.reason] !== undefined
      ? [question]
      : []
  );
  if (cannotContinue !== undefined)
    return `${stage} cannot continue: ${cannotContinue.cause ?? ''}`;
  const [stop] = read.questions.flatMap(question =>
    question.kind === 'stopped' ? [question] : []
  );
  const how = (
    of: Parameters<OutcomeWords>[0] | undefined,
    outcome: string | null | undefined
  ): string =>
    of === undefined || outcome == null ? 'with no outcome' : `(${outcomeOf(of, outcome)})`;
  if (stop === undefined) {
    // A start refused on the item stops it with no run of its own to name.
    const [refused] = read.questions.flatMap(question =>
      question.kind === 'refused_start' ? [question] : []
    );
    if (refused !== undefined) {
      // A server from before `cause` sends only the reason.
      const why = refused.cause ?? refused.start.reasonText;
      return why.charAt(0).toUpperCase() + why.slice(1);
    }
    return `${stage} ended ${how(run, run?.outcome)} and nothing followed`;
  }
  // The words are keyed on the run that stopped, which the question names.
  const stopped = read.runs.find(entry => entry.id === stop.stoppedIn.runId);
  const subject =
    stop.cancelled === true
      ? stateWords(stage, stopped, 'was cancelled')
      : `${stage} ended ${how(stopped ?? { workflow: stop.stoppedIn.workflow, pack: null }, stop.stoppedIn.outcome)}`;
  const what =
    stop.cause === undefined ? `${subject} and nothing followed` : `${subject}, but ${stop.cause}`;
  return stop.summary === null ? what : `${what}${what.endsWith('.') ? '' : '.'} ${stop.summary}`;
}

/** The run's stage with its state's own label, or with `plain` when it has none. */
function stateWords(
  stage: string,
  run: ItemRead['runs'][number] | undefined,
  plain: string
): string {
  const label = specificRunLabel(run);
  return label === undefined ? `${stage} ${plain}` : `${stage}: ${label}`;
}

/**
 * Why the item needs someone when attention found the process that owned its work gone:
 * nothing moves it until an operator acts. Undefined when no such question is open.
 */
function ownerGoneReason(read: ItemRead, stage: string): string | undefined {
  // The loss the engine stood the item at: the lost run it names, else the first loss.
  const losses = read.questions.filter(
    question => question.kind === 'owner_lost' || question.kind === 'preparation_lost'
  );
  const lost =
    losses.find(question => 'run' in question && question.run?.id === read.standing.runId) ??
    losses[0];
  if (lost === undefined) return undefined;
  if (lost.kind === 'preparation_lost') return 'A start lost the process preparing it';
  return `${stage}: ${lost.cause ?? ''}`;
}

/** What a queued item's next start waits for; null for an item in any other state. */
export const queuedWait = (read: ItemRead): StartWait | null =>
  read.standing.state === 'queued' ? itemStartWait(read) : null;

/**
 * The run a card can open because it holds the item's start: for a failed or stopped item, the
 * one that held the checkout of the refused start it names, on its own or on the item's stop
 * (`refusedStarts`); for a queued one, the run its next start waits for.
 */
export function startHolderId(read: ItemRead): string | undefined {
  if (!needsDecision(read)) return queuedWait(read)?.holderRunId;
  const [refused] = read.questions.flatMap(question =>
    question.kind === 'refused_start'
      ? [question.start]
      : question.kind === 'stopped'
        ? (question.refusedStarts ?? [])
        : []
  );
  return refused?.checkoutHeld?.runId;
}

/**
 * How a done item ended: its change merged, or the outcome that finished it in `outcomeOf`'s
 * words; Done when its run recorded none.
 */
export function howItEnded(read: ItemRead, outcomeOf: OutcomeWords): string {
  if (read.merged !== null) return 'Merged';
  const run = standingRun(read);
  return run?.outcome == null ? CHIP.done.label : outcomeOf(run, run.outcome);
}
