/**
 * Run status values plus the class-map helpers that express them visually.
 * Mapped to the app's semantic oklch design tokens from packages/web/src/index.css
 * so the spike renders in-brand.
 *
 * Status classes are kept separate from accent/primary classes: a primary CTA
 * must never collide with the "running" signal.
 */
import type { Run } from '../primitives/run';
import { formatDateTime } from './format';
import type { components } from '@/lib/api.generated';

export type RunStatus = Exclude<components['schemas']['WorkflowRun']['status'], 'pending'>;

export const statusLabel: Record<RunStatus, string> = {
  running: 'Running',
  paused: 'Waiting for approval',
  failed: 'Failed',
  completed: 'Completed',
  cancelled: 'Cancelled',
};

/**
 * The label every surface uses to name a run's state.
 *
 * A run a signal stopped is labelled `Interrupted` rather than `Failed` (#3479): it did
 * not break, and it is still resumable, so `Failed` sends the operator hunting for a bug
 * they caused with Ctrl-C. Only that stop reason earns its own label — the rest are
 * genuine execution failures. The label claims nothing about who sent the signal; the CLI
 * has room for a full line and attributes SIGINT to the operator there, while
 * `Interrupted` is equally true of a supervisor's SIGTERM.
 *
 * Deliberately the second copy of the CLI's wording rather than a shared builder: the web
 * client depends on no `@archon/*` package, and these are display strings that do not have
 * to be byte-identical to be correct.
 *
 * Because this is the ONE label function, the reason reaches the detail header, the
 * active-run card and the dock with none of them opting in, and without the "System" event
 * toggle that used to be the console's only account of why a run stopped and is off by
 * default.
 */
export function runStatusLabel(run: Run): string {
  if (run.status === 'running') return runningStatusLabel(run);
  if (run.status === 'failed') {
    const stopReason = run.stopReason;
    if (stopReason?.reason !== 'process_terminated') return statusLabel.failed;
    return stopReason.signal === undefined ? 'Interrupted' : `Interrupted (${stopReason.signal})`;
  }
  if (run.status === 'paused' && run.operatorPause?.state === 'paused') return 'Paused by operator';
  if (run.status !== 'paused' || run.wait == null) return statusLabel[run.status];
  if (run.wait.kind === 'attention') return 'Waiting for action';
  if (run.wait.kind === 'quota') return 'Waiting for provider limit';
  return run.wait.kind === 'event' ? 'Waiting for event' : 'Waiting until scheduled time';
}

/** The newest progress any of a run's stalled calls recorded, if it has any. */
export function latestToolProgress(
  calls: NonNullable<Run['toolCallAttention']>
): string | undefined {
  return calls.map(call => call.lastProgressAt).sort((a, b) => Date.parse(b) - Date.parse(a))[0];
}

/**
 * Whether a stalled call is only informational: the run recorded activity after the tool's
 * last progress, and that activity is recent enough to explain the silence now.
 *
 * `last_activity_at` is a throttled heartbeat. The stream handles a provider event and then
 * writes the heartbeat, so a heartbeat can land moments after the tool's last progress and
 * then the run can go quiet for hours. Only activity inside the stall threshold is evidence
 * of a run that is still moving; older activity is history, not liveness.
 */
export function toolCallSilenceIsInformational(
  run: Pick<Run, 'toolCallAttention' | 'lastActivityAt'>
): boolean {
  const calls = run.toolCallAttention;
  if (calls === null || calls === undefined || calls.length === 0) return false;
  const progressAt = latestToolProgress(calls);
  if (progressAt === undefined || run.lastActivityAt == null) return false;
  const activityAt = Date.parse(run.lastActivityAt);
  if (!(activityAt > Date.parse(progressAt))) return false;
  // Use the strictest configured threshold the stalls carry: the classification must not
  // downgrade a stall whose owner asked to hear about silence sooner.
  const thresholdMs = Math.min(...calls.map(call => call.thresholdMs));
  return Date.now() - activityAt <= thresholdMs;
}

// A stalled tool call outranks the owner state: it is the one the operator can act on —
// except when the run's own activity explains the silence, which the section calls
// informational. The label then says what is observed instead of what to act on.
function runningStatusLabel(run: Run): string {
  if (run.toolCallAttention?.length)
    return toolCallSilenceIsInformational(run)
      ? 'Running · tool calls silent'
      : 'Running · tool call needs attention';
  if (run.operatorPause?.state === 'requested') return 'Running · pause requested';
  if (run.ownerObservation === 'unreachable') return 'Running · owner not answering';
  if (run.ownerObservation === 'unknown') return 'Running · owner unknown';
  return statusLabel.running;
}

/**
 * Whether a run is presented as live progress. A running run stops looking live once the
 * server reports its owner `unreachable` or `unknown`; its status stays `running` because
 * only the engine or the operator changes it. Quiet output never makes a run not live.
 */
export function isRunLive(run: Pick<Run, 'status' | 'ownerObservation'>): boolean {
  return (
    run.status === 'running' &&
    run.ownerObservation !== 'unreachable' &&
    run.ownerObservation !== 'unknown'
  );
}

/** A running run that is not live counts its time from launch, not as live progress. */
export function runElapsedLabel(
  run: Pick<Run, 'status' | 'ownerObservation'>,
  elapsed: string
): string {
  return run.status === 'running' && !isRunLive(run) ? `since launch ${elapsed}` : elapsed;
}

/** Why a running run is not shown as live, for the surfaces that have room to say so. */
export function ownerObservationHint(run: Run): string | null {
  if (run.status !== 'running') return null;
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
  const { by, via, at } = pause.requested;
  // The generated type loses the answerer union to `unknown`; it is `{ declared }`,
  // `{ userId }` or null.
  const name =
    typeof by === 'object' && by !== null
      ? 'declared' in by
        ? by.declared
        : 'userId' in by
          ? by.userId
          : null
      : null;
  const who = typeof name === 'string' ? `${name} via ${via}` : via;
  if (pause.state === 'requested')
    return `Pause requested by ${who} at ${formatDateTime(at)}; the run pauses when its running nodes finish.`;
  return `Paused by ${who} at ${formatDateTime(pause.pausedAt ?? at)}. Resume: archon workflow resume ${run.id}`;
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
