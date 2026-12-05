import type { CSSProperties, ReactElement } from 'react';
import { elapsedSince, formatElapsed } from '../lib/format';
import { stepModelLabel, type RunStep } from '../lib/step-model';

/** How the run around a strip is presented; it decides how a running step is drawn. */
interface StripRun {
  /** Whether the run is presented as live progress; a running step moves only then. */
  live: boolean;
  /** A paused run is not working its current step: it waits there, and is drawn so. */
  paused: boolean;
  /** A quiet run's running step is drawn as the warning, still. */
  quiet: boolean;
}

// Inline colours: the console scope's wildcard border-color rule repaints Tailwind
// utilities (see theme.css), and a segment's colour is its whole meaning.
const STEP_COLOR: Record<RunStep['state'], string> = {
  completed: 'var(--success)',
  running: 'var(--running)',
  failed: 'var(--error)',
  pending: 'var(--border-bright)',
  skipped: 'var(--border)',
};

const RUNNING_STRIPE =
  'repeating-linear-gradient(110deg, var(--running) 0 14px, color-mix(in oklch, var(--running), white 22%) 14px 28px)';

const NO_STEPS_DASH =
  'repeating-linear-gradient(90deg, var(--border-bright) 0 6px, transparent 6px 12px)';

const NAME_CLASS: Record<RunStep['state'], string> = {
  completed: 'font-medium text-text-secondary',
  running: 'font-semibold text-text-primary',
  failed: 'font-medium text-error',
  pending: 'font-medium text-text-tertiary',
  skipped: 'font-medium text-text-tertiary line-through',
};

/** A running step the run is not working: it waits at a gate, or the run went quiet. */
function isHeld(step: RunStep, run: StripRun): boolean {
  return step.state === 'running' && (run.paused || run.quiet);
}

/** The fill of a step's segment or dot, and whether it moves. */
function stepFill(step: RunStep, run: StripRun): { style: CSSProperties; moving: boolean } {
  if (isHeld(step, run)) return { style: { background: 'var(--warning)' }, moving: false };
  if (step.state === 'running' && run.live) {
    return { style: { backgroundImage: RUNNING_STRIPE }, moving: true };
  }
  return { style: { background: STEP_COLOR[step.state] }, moving: false };
}

function stepTitle(step: RunStep, run: StripRun): string {
  return `${step.node_id} · ${run.paused && step.state === 'running' ? 'waiting' : step.state}`;
}

/** How long a step took, or has been running; null for a step with no recorded timing. */
function stepDuration(step: RunStep): string | null {
  if (step.duration_ms !== undefined) return formatElapsed(step.duration_ms / 1000);
  return step.state === 'running' && step.started_at !== undefined
    ? formatElapsed(elapsedSince(step.started_at))
    : null;
}

function StepBar({
  step,
  run,
  height,
}: {
  step: RunStep;
  run: StripRun;
  height: string;
}): ReactElement {
  const { style, moving } = stepFill(step, run);
  return (
    <div
      title={stepTitle(step, run)}
      className={`${height} rounded-sm ${moving ? 'animate-step-stripe motion-reduce:animate-none' : ''}`}
      style={style}
    />
  );
}

/** A step's name and time, then what it ran on, under its segment. */
function StepLabel({ step, run }: { step: RunStep; run: StripRun }): ReactElement {
  const duration = stepDuration(step);
  const model = stepModelLabel(step);
  const text = [step.node_id, duration, model].filter(part => part !== null).join(' · ');
  return (
    <div className="mt-1.5 min-w-0 text-console-11 text-text-tertiary" title={text}>
      <div className="truncate">
        <span className={isHeld(step, run) ? 'font-semibold text-warning' : NAME_CLASS[step.state]}>
          {step.node_id}
        </span>
        {duration !== null ? <span className="ml-1 tabular-nums">{duration}</span> : null}
      </div>
      {model !== null ? (
        <div
          className={`truncate font-mono text-console-10 ${
            step.state === 'running' ? 'text-[color:var(--running)]' : ''
          }`}
        >
          {model}
        </div>
      ) : null}
    </div>
  );
}

/**
 * A run's steps as one status-coloured segment each, in workflow order: done teal, the
 * running step blue and moving while the run is live, pending grey. `full` spans its
 * container and can name each step below its segment; `mini` is a fixed-width strip for a
 * table cell. A run with no steps yet draws one placeholder bar, so every run keeps the
 * same shape.
 */
export function RunStepStrip({
  steps,
  size,
  named = false,
  className = '',
  ...run
}: StripRun & {
  steps: readonly RunStep[];
  size: 'full' | 'mini';
  /** Adds each step's name, time and model below its segment (`full` only). */
  named?: boolean;
  className?: string;
}): ReactElement {
  const height = size === 'full' ? 'h-1' : 'h-1.25';
  const width = size === 'full' ? 'w-full' : 'w-21 shrink-0';
  if (steps.length === 0) {
    return (
      <div aria-label="No step has started" className={`${width} ${className}`}>
        <div
          className={`${height} rounded-sm`}
          style={
            size === 'full'
              ? { backgroundImage: NO_STEPS_DASH }
              : { background: STEP_COLOR.pending }
          }
        />
      </div>
    );
  }
  const done = steps.filter(step => step.state === 'completed').length;
  return (
    <ol
      aria-label={`${done.toString()} of ${steps.length.toString()} steps done`}
      className={`flex ${size === 'full' ? 'gap-1' : 'gap-0.5'} ${width} ${className}`}
    >
      {steps.map(step => (
        <li key={step.node_id} className="min-w-0 flex-1">
          <StepBar step={step} run={run} height={height} />
          {named && size === 'full' ? <StepLabel step={step} run={run} /> : null}
        </li>
      ))}
    </ol>
  );
}

/** A run's steps as a vertical list: a status dot, the name and model, and the time. */
export function RunStepList({
  steps,
  ...run
}: StripRun & { steps: readonly RunStep[] }): ReactElement | null {
  if (steps.length === 0) return null;
  return (
    <ol className="grid gap-1">
      {steps.map(step => {
        const duration = stepDuration(step);
        const model = stepModelLabel(step);
        const pending = step.state === 'pending';
        return (
          <li
            key={step.node_id}
            title={stepTitle(step, run)}
            className="grid grid-cols-[auto_minmax(0,1fr)_auto] items-center gap-2 text-console-12 text-text-tertiary"
          >
            <span
              aria-hidden
              className="h-2 w-2 rounded-full border"
              style={
                pending
                  ? { borderColor: 'var(--border-bright)' }
                  : { borderColor: 'transparent', ...stepFill(step, { ...run, live: false }).style }
              }
            />
            <span className="truncate">
              <span
                className={
                  isHeld(step, run) ? 'font-semibold text-warning' : NAME_CLASS[step.state]
                }
              >
                {step.node_id}
              </span>
              {model !== null ? (
                <span
                  className={`ml-1.5 font-mono text-console-10 ${
                    step.state === 'running' ? 'text-[color:var(--running)]' : ''
                  }`}
                >
                  {model}
                </span>
              ) : null}
            </span>
            <span className="font-mono text-console-11 tabular-nums">{duration ?? ''}</span>
          </li>
        );
      })}
    </ol>
  );
}
