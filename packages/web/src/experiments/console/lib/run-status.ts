/**
 * Run status values plus the class-map helpers that express them visually.
 * Mapped to the app's semantic oklch design tokens from packages/web/src/index.css
 * so the spike renders in-brand.
 *
 * Status classes are kept separate from accent/primary classes: a primary CTA
 * must never collide with the "running" signal.
 */
import { stuckLabel, type Run } from '../primitives/run';
import { formatDateTime } from './format';
import type { components } from '@/lib/api.generated';

/** A run's status as the server stores it. */
type StoredStatus = components['schemas']['WorkflowRun']['status'];
/** The status of a `Run`, which holds a stored `pending` as `running` with `waitingToStart`. */
export type RunStatus = Exclude<StoredStatus, 'pending'>;

/** The plain name of each stored status. */
export const statusLabel: Record<StoredStatus, string> = {
  pending: 'Waiting to start',
  running: 'Running',
  paused: 'Paused',
  failed: 'Failed',
  completed: 'Completed',
  cancelled: 'Cancelled',
};

/** The status whose colours a stored status is drawn in: one that waits to start takes amber. */
export function statusTone(stored: StoredStatus): RunStatus {
  return stored === 'pending' ? 'paused' : stored;
}

export const statusGlyph: Record<RunStatus, string> = {
  running: '•',
  paused: '•',
  completed: '✓',
  failed: '✕',
  cancelled: '◌',
};

/**
 * The `cancel:` node that ended the run and its reason (#6669), or null for any other run.
 * For a surface that shows the node or the reason; the run's label is `runStatusLabel`'s.
 */
export function workflowEnding(
  run: Pick<Run, 'status' | 'cancelledByNode'>
): NonNullable<Run['cancelledByNode']> | null {
  return run.status === 'cancelled' ? (run.cancelledByNode ?? null) : null;
}

/**
 * What a run's label is made from. An item read lists a run with fewer of these facts than a
 * `Run` has (`itemRunState`); the label then says only what the facts it has support.
 */
export type RunStateFacts = Pick<Run, 'status'> &
  Partial<
    Pick<
      Run,
      | 'stopReason'
      | 'cancelledByNode'
      | 'waitingToStart'
      | 'awaitingExecution'
      | 'ownerObservation'
      | 'quietElsewhere'
      | 'toolCallAttention'
      | 'stopping'
      | 'attention'
      | 'wait'
    >
  > & { operatorPause?: Pick<NonNullable<Run['operatorPause']>, 'state'> | null };

/**
 * The label every surface uses to name the state of a run it has read, one an item read lists
 * included. A sub-run listed on its parent's page (`StepSubRuns`) is not read: only its stored
 * status is known, so it shows the plain `statusLabel`, and its own page can say more.
 *
 * A run a signal stopped is labelled `Interrupted` rather than `Failed` (#3479): it did
 * not break, and it is still resumable, so `Failed` sends the operator hunting for a bug
 * they caused with Ctrl-C. Only that stop reason earns its own label — the rest are
 * genuine execution failures. The label claims nothing about who sent the signal; the CLI
 * has room for a full line and attributes SIGINT to the operator there, while
 * `Interrupted` is equally true of a supervisor's SIGTERM.
 *
 * A run its own `cancel:` node ended is not `Cancelled`: no operator stopped it.
 *
 * Deliberately the second copy of the CLI's wording rather than a shared builder: the web
 * client depends on no `@archon/*` package, and these are display strings that do not have
 * to be byte-identical to be correct.
 *
 * Because this is the ONE label function, a new label is added here and nowhere else: a
 * surface that shows a run calls it and keeps no words of its own. One that needs to know
 * whether the label is only the plain status compares it with `statusLabel[run.status]`
 * and never names a particular label.
 */
export function runStatusLabel(run: RunStateFacts): string {
  if (run.status === 'running') return runningStatusLabel(run);
  if (run.status === 'failed') {
    const stopReason = run.stopReason;
    if (stopReason?.reason !== 'process_terminated') return statusLabel.failed;
    return stopReason.signal === undefined ? 'Interrupted' : `Interrupted (${stopReason.signal})`;
  }
  if (workflowEnding(run) !== null) return 'Ended by the workflow';
  return run.status === 'paused' ? pausedStatusLabel(run) : statusLabel[run.status];
}

function pausedStatusLabel(run: RunStateFacts): string {
  if (run.stopping === true)
    return run.ownerObservation === 'unreachable'
      ? 'Paused · owner not answering'
      : 'Paused · stopping';
  if (run.operatorPause?.state === 'paused') return 'Paused by operator';
  if (run.attention?.kind === 'unreadable') return stuckLabel(run.attention);
  // The server's attention decides whether the operator is asked; the wait only says what for.
  if (run.attention?.kind === 'attention') return 'Waiting for action';
  if (run.wait == null) return statusLabel.paused;
  // The server no longer asks about this attention wait. The answer is read only to say
  // "Answered": a wait kept after a bare resume or a source release has none, and must
  // neither ask the operator to act nor claim an answer was recorded.
  if (run.wait.kind === 'attention') return run.wait.answer === undefined ? 'Paused' : 'Answered';
  if (run.wait.kind === 'quota') return 'Waiting for provider limit';
  if (run.wait.kind === 'children') return 'Waiting on sub-runs';
  return run.wait.kind === 'event' ? 'Waiting for event' : 'Waiting until scheduled time';
}

/**
 * Whether a run waiting to start is being set up: it is admitted, and the server does not find
 * that no process runs it.
 */
export function isBeingSetUp(run: Pick<Run, 'waitingToStart' | 'awaitingExecution'>): boolean {
  return (
    run.waitingToStart === true &&
    run.awaitingExecution != null &&
    run.awaitingExecution.state !== 'unowned'
  );
}

/** What every surface calls a stall. */
export const STALLED_LABEL = 'Stalled';

/**
 * Whether a running run is stalled, as the attention list has it: it has overdue tool calls,
 * and its owner is neither gone nor listed as quiet on another machine. A process that died
 * mid-call leaves its calls on the row, and then the owner is what there is to act on. While
 * the list cannot be read, the row alone decides. Other activity of the run does not undo a
 * stall: parallel nodes can move while one is stuck.
 */
export function isStalled(
  run: Pick<Run, 'status' | 'toolCallAttention' | 'ownerObservation' | 'quietElsewhere'>
): boolean {
  return (
    run.status === 'running' &&
    (run.toolCallAttention?.length ?? 0) > 0 &&
    run.ownerObservation !== 'unreachable' &&
    run.quietElsewhere === undefined
  );
}

/** The status whose colours a run is drawn in: a stalled run takes the amber of a waiting one. */
export function runTone(
  run: Pick<
    Run,
    'status' | 'toolCallAttention' | 'ownerObservation' | 'quietElsewhere' | 'waitingToStart'
  >
): RunStatus {
  return isStalled(run)
    ? 'paused'
    : statusTone(run.waitingToStart === true ? 'pending' : run.status);
}

// An owner that is gone outranks a requested stop or pause, because no process is left to carry
// it out. A stop outranks a stall it ends, and a stall an unknown owner and a requested pause.
function runningStatusLabel(run: RunStateFacts): string {
  if (run.waitingToStart === true) return isBeingSetUp(run) ? 'Being set up' : statusLabel.pending;
  if (run.ownerObservation === 'unreachable') return 'Running · owner not answering';
  if (run.stopping === true) return 'Running · stopping';
  if (isStalled(run)) return `Running · ${STALLED_LABEL.toLowerCase()}`;
  if (run.operatorPause?.state === 'requested') return 'Running · pause requested';
  if (run.ownerObservation === 'unknown') return 'Running · owner unknown';
  return statusLabel.running;
}

/**
 * Whether a run is presented as live progress. A running run stops looking live once the
 * server reports its owner `unreachable` or `unknown`; its status stays `running` because
 * only the engine or the operator changes it. Quiet output never makes a run not live.
 */
export function isRunLive(
  run: Pick<Run, 'status' | 'ownerObservation' | 'waitingToStart'>
): boolean {
  return (
    run.status === 'running' &&
    run.waitingToStart !== true &&
    run.ownerObservation !== 'unreachable' &&
    run.ownerObservation !== 'unknown'
  );
}

/** A running run that is not live counts its time from launch, not as live progress. */
export function runElapsedLabel(
  run: Pick<Run, 'status' | 'ownerObservation' | 'waitingToStart'>,
  elapsed: string
): string {
  return run.status === 'running' && !isRunLive(run) ? `since launch ${elapsed}` : elapsed;
}

/** Why a running run, or a paused one asked to stop, is not shown as live, for the surfaces that have room to say so. */
export function ownerObservationHint(run: Run): string | null {
  if (run.status !== 'running' && run.stopping !== true) return null;
  if (run.ownerObservation === 'unreachable')
    return "No process on this server's host answers for this run. If its work has stopped, abandon it to release the record.";
  if (run.ownerObservation === 'unknown')
    return "This server cannot observe the run's owner (another host or user, or no answer in time). Progress is not live here.";
  return null;
}

/**
 * Who paused the run, when, and how to continue it; the console has no resume button for
 * an operator pause, so it names the CLI command. Null when no operator pause applies.
 */
export function operatorPauseHint(run: Run): string | null {
  const pause = run.operatorPause;
  if (pause == null) return null;
  if (pause.state === 'requested')
    return `Pause requested by ${pause.who} at ${formatDateTime(pause.requested.at)}; the run pauses when its running nodes, loop rounds and list items finish.`;
  return `Paused by ${pause.who} at ${formatDateTime(pause.pausedAt ?? pause.requested.at)}. Resume: archon workflow resume --run ${run.id}`;
}

/**
 * Status → class mappings.
 *
 * Color discipline:
 *   running   → blue  (active; pulsing strip while live, still otherwise)
 *   paused    → amber (waiting for human; pulsing dot)
 *   failed    → red
 *   completed → green (execution reached completion; muted strip, no pulse)
 *   cancelled → grey  (muted, user-stopped)
 *
 * The running blue uses an ad-hoc arbitrary value because the spike's theme
 * introduces `--running` as a new token that isn't in the production
 * `@theme inline` map. Completed reuses the production `--success` (green)
 * at lower opacity so it signals lifecycle completion without replacing the
 * separate workflow-authored outcome.
 */
export const statusStripClass: Record<RunStatus, string> = {
  running:
    'bg-[color:var(--running)] shadow-[0_0_12px_color-mix(in_oklch,var(--running),transparent_60%)] animate-pulse',
  paused: 'bg-warning',
  failed: 'bg-error',
  completed: 'bg-success/40',
  cancelled: 'bg-text-tertiary/40',
};

/** The running strip for a run that is not live: same colour, no glow or pulse. */
export const stillRunningStripClass = 'bg-[color-mix(in_oklch,var(--running),transparent_60%)]';

export const statusTextClass: Record<RunStatus, string> = {
  running: 'text-[color:var(--running)]',
  paused: 'text-warning',
  failed: 'text-error',
  completed: 'text-success/80',
  cancelled: 'text-text-tertiary',
};

export const statusDotClass: Record<RunStatus, string> = {
  running: 'bg-[color:var(--running)]',
  paused: 'bg-warning animate-pulse',
  failed: 'bg-error',
  completed: 'bg-success',
  cancelled: 'bg-text-tertiary/60',
};
