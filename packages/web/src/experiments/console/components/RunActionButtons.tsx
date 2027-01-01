/** The buttons and feedback of the actions `useRunActions` runs, wherever they are offered. */
import type { MouseEvent, ReactElement } from 'react';
import { Link } from 'react-router';
import type { RunAction, RunActions } from '../lib/use-run-actions';
import { runDetailPath } from '../primitives/run';

/**
 * Runs `onClick` without the click reaching a run card or row, which would open the run. Each
 * control here stops its own click, since all of them can sit inside one.
 */
const own =
  (onClick: () => void) =>
  (event: MouseEvent): void => {
    event.stopPropagation();
    onClick();
  };

interface ActionButtonProps {
  busy: RunAction | null;
  onClick: () => void;
}

/** The look of the action that leads a run's bar. */
const PRIMARY =
  'brand-bar rounded-lg px-5 py-2.5 text-console-13 font-bold text-white shadow-[0_6px_18px_-8px_color-mix(in_oklch,var(--brand-magenta),transparent_20%)] transition-all hover:-translate-y-px hover:brightness-110 disabled:translate-y-0 disabled:opacity-50 disabled:shadow-none';

export function PauseButton({ busy, onClick }: ActionButtonProps): ReactElement {
  return (
    <button
      type="button"
      onClick={own(onClick)}
      disabled={busy !== null}
      className="rounded-lg border border-border-bright bg-surface-elevated px-4.5 py-2.5 text-console-13 font-semibold text-text-secondary transition-colors hover:bg-surface-hover hover:text-text-primary disabled:opacity-50"
    >
      {busy === 'pause' ? 'Pausing…' : 'Pause'}
    </button>
  );
}

export function CancelButton({ busy, onClick }: ActionButtonProps): ReactElement {
  return (
    <button
      type="button"
      onClick={own(onClick)}
      disabled={busy !== null}
      className="rounded-lg border border-error/40 px-4.5 py-2.5 text-console-13 font-semibold text-error transition-colors hover:bg-error/10 disabled:opacity-50"
    >
      {busy === 'cancel' ? 'Cancelling…' : 'Cancel'}
    </button>
  );
}

export function ResumeButton({ busy, onClick }: ActionButtonProps): ReactElement {
  return (
    <button type="button" onClick={own(onClick)} disabled={busy !== null} className={PRIMARY}>
      {busy === 'resume' ? 'Resuming…' : 'Resume'}
    </button>
  );
}

export function RestartButton({
  busy,
  onClick,
  primary = false,
}: ActionButtonProps & {
  /** It stands in the place of Resume, as the first way on. */
  primary?: boolean;
}): ReactElement {
  return (
    <button
      type="button"
      onClick={own(onClick)}
      disabled={busy !== null}
      className={
        primary
          ? PRIMARY
          : 'rounded-lg border border-border-bright bg-surface-elevated px-4.5 py-2.5 text-console-13 font-semibold text-text-secondary transition-colors hover:bg-surface-hover hover:text-text-primary disabled:opacity-50'
      }
    >
      {busy === 'restart' ? 'Restarting…' : 'Restart'}
    </button>
  );
}

export function AbandonButton({ busy, onClick }: ActionButtonProps): ReactElement {
  return (
    <button
      type="button"
      onClick={own(onClick)}
      disabled={busy !== null}
      className="rounded-lg border border-border-bright bg-surface-elevated px-4.5 py-2.5 text-console-13 font-semibold text-text-secondary transition-colors hover:bg-surface-hover hover:text-text-primary disabled:opacity-50"
    >
      {busy === 'abandon' ? 'Abandoning…' : 'Abandon'}
    </button>
  );
}

export function ActionFeedback({
  notice,
  error,
  resumeRefused,
  restarted = null,
}: Pick<RunActions, 'notice' | 'error' | 'resumeRefused'> &
  Partial<Pick<RunActions, 'restarted'>>): ReactElement | null {
  if (error !== null) {
    const holder = resumeRefused?.holderRunId ?? null;
    return (
      <span className="ml-2 min-w-0 whitespace-pre-line font-mono text-console-11 text-error [overflow-wrap:anywhere]">
        {error}
        {holder === null ? null : (
          <>
            {' '}
            <Link
              to={runDetailPath({ id: holder, projectId: null })}
              // Inside a run card, which would open its own run instead.
              onClick={event => event.stopPropagation()}
              className="underline hover:text-text-primary"
            >
              Open run {holder.slice(0, 8)}
            </Link>
          </>
        )}
      </span>
    );
  }
  if (restarted !== null)
    return (
      <span
        role="status"
        className="ml-2 min-w-0 font-mono text-console-11 text-text-secondary [overflow-wrap:anywhere]"
      >
        {restarted.newRunId === null ? (
          'Restart recorded; it starts once its host prepares it.'
        ) : restarted.status === 'queued' ? (
          // No run has this id until the start is admitted, so its run page would not load.
          <>
            Restart queued; it starts once what it waits for clears. Check it with{' '}
            <span className="select-text break-all">archon workflow get {restarted.newRunId}</span>
          </>
        ) : (
          <>
            Restarted as{' '}
            <Link
              to={runDetailPath({ id: restarted.newRunId, projectId: null })}
              onClick={event => event.stopPropagation()}
              className="underline hover:text-text-primary"
            >
              run {restarted.newRunId.slice(0, 8)}
            </Link>
          </>
        )}
      </span>
    );
  return notice !== null ? (
    <span
      role="status"
      className="ml-2 min-w-0 font-mono text-console-11 text-text-secondary [overflow-wrap:anywhere]"
    >
      {notice}
    </span>
  ) : null;
}
