import { useState, type ReactElement } from 'react';
import { useNavigate } from 'react-router';
import { continuePath, rerunPath } from '../lib/rerun';
import * as skill from '../skills';
import { HttpError } from '../lib/http';
import { invalidate } from '../store/cache';
import { K } from '../store/keys';
import type { Run } from '../primitives/run';
import { isLegacyAttention } from './AttentionAnswerPanel';
import { extractStructuredReturnEntries } from './RunReturnDetails';

type RunAction = 'cancel' | 'resume' | 'abandon';

interface RunActionBarProps {
  run: Run;
}

const CONFIRMATION: Record<Exclude<RunAction, 'resume'>, (run: Run) => string> = {
  cancel: run => `Cancel the running ${run.workflow} run? It stops and cannot be resumed.`,
  abandon: run => `Abandon the ${run.workflow} run? It is cancelled and cannot be resumed.`,
};

/** Cancel and abandon end the run for good, so a stray click must not; resume needs no asking. */
function confirmed(action: RunAction, run: Run): boolean {
  return action === 'resume' || globalThis.confirm(CONFIRMATION[action](run));
}

function offersRunningAbandon(run: Run, cancelRefused: boolean): boolean {
  return run.status === 'running' && (cancelRefused || run.ownerObservation === 'unreachable');
}

/**
 * Sticky bottom action bar. Contents are state-sensitive:
 *   running   → Cancel; Abandon too when the server reports the owner unreachable or
 *               once cancel was refused (409: no live owner answered, or it could not
 *               be stopped). Abandon is then how the
 *               operator releases a run whose process is gone.
 *   paused    → Abandon for attention and provider-limit waits; Resume too for a
 *               provider-limit wait (it continues by itself, Resume tries sooner) and for
 *               an attention wait paused before answers existed; AttentionAnswerPanel
 *               answers attention waits, gates use ApprovalPanel
 *   failed    → Resume · Abandon · Re-run; no Resume for a run that failed at launch,
 *               which has no checkout to resume in
 *   completed → Re-run when the run has a project
 *   cancelled → Re-run
 *
 * Demo runs short-circuit the backend calls.
 */
export function RunActionBar({ run }: RunActionBarProps): ReactElement | null {
  const [busy, setBusy] = useState<RunAction | null>(null);
  const [error, setError] = useState<string | null>(null);
  // What the server said a resume started. A resumed run that fails again the same
  // way leaves the page unchanged, so the click needs its own acknowledgement.
  const [notice, setNotice] = useState<string | null>(null);
  const [cancelRefused, setCancelRefused] = useState(false);
  const isDemo = run.id.startsWith('demo-');

  const call = async (action: RunAction): Promise<void> => {
    if (!isDemo && !confirmed(action, run)) return;
    setBusy(action);
    setError(null);
    setNotice(null);
    try {
      if (!isDemo) {
        if (action === 'cancel') await skill.cancelRun(run.id);
        if (action === 'resume') setNotice(await skill.resumeRun(run.id));
        if (action === 'abandon') await skill.abandonRun(run.id);
      }
      invalidate('runs');
      invalidate(K.run(run.id));
    } catch (e: unknown) {
      if (action === 'cancel' && e instanceof HttpError && e.status === 409) {
        setCancelRefused(true);
      }
      setError(actionErrorMessage(e));
    } finally {
      setBusy(null);
    }
  };

  const abandonableWait =
    run.attention?.kind === 'attention' || run.attention?.kind === 'usage_limit';
  if (run.status === 'paused' && !abandonableWait) return null;
  // An attention wait is answered in its own panel; only one paused before answers
  // existed still continues with a bare resume.
  const canResume = offersResume(run);

  return (
    <div className="sticky bottom-0 border-t border-border bg-surface px-7.5 py-3.5">
      <div className="flex items-center gap-2.75">
        {run.status === 'running' ? (
          <button
            type="button"
            onClick={() => void call('cancel')}
            disabled={busy !== null}
            className="rounded-lg border border-error/40 px-4.5 py-2.5 text-console-13 font-semibold text-error transition-colors hover:bg-error/10 disabled:opacity-50"
          >
            {busy === 'cancel' ? 'Cancelling…' : 'Cancel'}
          </button>
        ) : null}

        {offersRunningAbandon(run, cancelRefused) ? (
          <AbandonButton busy={busy} onClick={() => void call('abandon')} />
        ) : null}

        {run.status === 'failed' || abandonableWait ? (
          <>
            {canResume ? (
              <button
                type="button"
                onClick={() => void call('resume')}
                disabled={busy !== null}
                className="brand-bar rounded-lg px-5 py-2.5 text-console-13 font-bold text-white shadow-[0_6px_18px_-8px_color-mix(in_oklch,var(--brand-magenta),transparent_20%)] transition-all hover:-translate-y-px hover:brightness-110 disabled:translate-y-0 disabled:opacity-50 disabled:shadow-none"
              >
                {busy === 'resume' ? 'Resuming…' : 'Resume'}
              </button>
            ) : null}
            <AbandonButton busy={busy} onClick={() => void call('abandon')} />
          </>
        ) : null}

        <RerunAction run={run} />

        <ActionFeedback notice={notice} error={error} />
      </div>
    </div>
  );
}

function ActionFeedback({
  notice,
  error,
}: {
  notice: string | null;
  error: string | null;
}): ReactElement | null {
  if (error !== null) {
    return (
      <span className="ml-2 whitespace-pre-line font-mono text-console-11 text-error">{error}</span>
    );
  }
  return notice !== null ? (
    <span role="status" className="ml-2 font-mono text-console-11 text-text-secondary">
      {notice}
    </span>
  ) : null;
}

function offersResume(run: Run): boolean {
  return (
    (run.status === 'failed' && run.stopReason?.reason !== 'launch_failed') ||
    run.attention?.kind === 'usage_limit' ||
    (run.attention?.kind === 'attention' && isLegacyAttention(run.attention))
  );
}

function isContinueEligible(run: Run): run is Run & { projectId: string } {
  return (
    run.projectId !== null &&
    run.workflow !== '' &&
    !run.id.startsWith('demo-') &&
    (run.status === 'completed' || run.status === 'failed')
  );
}

function ContinueActionButton({ run }: { run: Run }): ReactElement | null {
  const navigate = useNavigate();
  if (!isContinueEligible(run)) return null;
  const emphasize =
    run.status === 'failed' ||
    run.outcome === 'failed' ||
    extractStructuredReturnEntries(run.terminalRecord).length > 0;
  return (
    <button
      type="button"
      onClick={() => navigate(continuePath(run))}
      className={
        emphasize
          ? 'brand-bar rounded-lg px-5 py-2.5 text-console-13 font-bold text-white shadow-[0_6px_18px_-8px_color-mix(in_oklch,var(--brand-magenta),transparent_20%)] transition-all hover:-translate-y-px hover:brightness-110'
          : 'rounded-lg border bg-surface-elevated px-4.5 py-2.5 text-console-13 font-semibold text-text-secondary transition-colors hover:bg-surface-hover hover:text-text-primary'
      }
      style={emphasize ? undefined : { borderColor: 'var(--border-bright)' }}
    >
      Continue with note
    </button>
  );
}

function RerunAction({ run }: RunActionBarProps): ReactElement | null {
  const navigate = useNavigate();
  const isDemo = run.id.startsWith('demo-');
  const canRerun =
    run.projectId !== null &&
    run.workflow !== '' &&
    !isDemo &&
    run.status !== 'running' &&
    run.status !== 'paused';

  const onRerun = (): void => {
    if (!canRerun || run.projectId === null) return;
    navigate(rerunPath({ ...run, projectId: run.projectId }));
  };

  return canRerun ? (
    <>
      <ContinueActionButton run={run} />
      <button
        type="button"
        onClick={onRerun}
        className="rounded-lg border bg-surface-elevated px-4.5 py-2.5 text-console-13 font-semibold text-text-secondary transition-colors hover:bg-surface-hover hover:text-text-primary"
        style={{ borderColor: 'var(--border-bright)' }}
      >
        Re-run
      </button>
    </>
  ) : run.status === 'completed' || run.status === 'cancelled' ? (
    <span className="text-console-12 text-text-tertiary">
      This run is {run.status}. Choose a project to start a new run.
    </span>
  ) : null;
}

function actionErrorMessage(error: unknown): string {
  return error instanceof HttpError && error.serverError !== undefined
    ? error.serverError
    : error instanceof Error
      ? error.message
      : 'Action failed.';
}

function AbandonButton({
  busy,
  onClick,
}: {
  busy: RunAction | null;
  onClick: () => void;
}): ReactElement {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={busy !== null}
      className="rounded-lg border bg-surface-elevated px-4.5 py-2.5 text-console-13 font-semibold text-text-secondary transition-colors hover:bg-surface-hover hover:text-text-primary disabled:opacity-50"
      // Inline because the console scope's wildcard border-color rule
      // repaints Tailwind border utilities (see theme.css).
      style={{ borderColor: 'var(--border-bright)' }}
    >
      {busy === 'abandon' ? 'Abandoning…' : 'Abandon'}
    </button>
  );
}
