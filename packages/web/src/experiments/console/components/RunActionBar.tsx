import type { ReactElement } from 'react';
import { Link, useNavigate } from 'react-router';
import { continuePath, rerunPath } from '../lib/rerun';
import { shortRunId } from '../lib/format';
import { workflowEnding } from '../lib/run-status';
import { useRunActions } from '../lib/use-run-actions';
import type { RunAction } from '../lib/use-run-actions';
import { runDetailPath, type Run } from '../primitives/run';
import {
  AbandonButton,
  ActionFeedback,
  CancelButton,
  PauseButton,
  ResumeButton,
} from './RunActionButtons';
import { extractStructuredReturnEntries } from './RunReturnDetails';

interface RunActionBarProps {
  run: Run;
}

function offersRunningAbandon(run: Run, cancelOffersAbandon: boolean): boolean {
  return (
    run.status === 'running' && (cancelOffersAbandon || run.ownerObservation === 'unreachable')
  );
}

function SubRunPauseHint({ run, parentRunId }: { run: Run; parentRunId: string }): ReactElement {
  const target = run.rootRun ?? { id: parentRunId, projectId: run.projectId };
  const relation = run.rootRun ? 'root' : 'parent';
  return (
    <span className="text-console-12 text-text-tertiary">
      Check the root run for available actions.{' '}
      <Link
        to={runDetailPath(target)}
        title={target.id}
        className="underline hover:text-text-primary"
      >
        Open {relation} run {shortRunId(target.id)}
      </Link>
    </span>
  );
}

function PauseAction({
  run,
  busy,
  onPause,
}: {
  run: Run;
  busy: RunAction | null;
  onPause: () => void;
}): ReactElement | null {
  if (run.operatorPause?.state === 'requested') return null;
  if (run.operatorActions?.pause !== false) {
    return <PauseButton busy={busy} onClick={onPause} />;
  }
  return run.parentRunId ? <SubRunPauseHint run={run} parentRunId={run.parentRunId} /> : null;
}

/**
 * Sticky bottom action bar. Contents are state-sensitive:
 *   running   → Pause, until a pause is requested · Cancel; Abandon too when the server reports the owner unreachable or
 *               once cancel was refused because no live owner answered or it could not
 *               be stopped. Abandon is then how the operator releases a run whose
 *               process is gone.
 *   paused    → Abandon for attention and provider-limit waits; Resume too for a
 *               provider-limit wait (it continues by itself, Resume tries sooner);
 *               AttentionAnswerPanel answers attention waits
 *   failed    → Resume · Abandon · Re-run; no Resume for a run whose record the server
 *               says refuses one (`resumeRefusal`: no checkout, retired files, or a
 *               workflow source that could not be used)
 *   completed → Re-run when the run has a project
 *   cancelled → Re-run
 */
export function RunActionBar({ run }: RunActionBarProps): ReactElement | null {
  const { busy, error, notice, cancelOffersAbandon, resumeRefused, call } = useRunActions(run);

  const abandonableWait =
    run.attention?.kind === 'attention' || run.attention?.kind === 'usage_limit';
  if (run.status === 'paused' && !abandonableWait) return null;
  // An attention wait is answered in its own panel; only one paused before answers
  // existed still continues with a bare resume.
  const canResume = offersResume(run) && resumeRefused?.closed !== true;

  return (
    <div className="sticky bottom-0 border-t border-border bg-surface px-7.5 py-3.5">
      <div className="flex flex-wrap items-center gap-2.75">
        {run.status === 'running' ? (
          <PauseAction run={run} busy={busy} onPause={() => void call('pause')} />
        ) : null}

        {run.status === 'running' ? (
          <CancelButton busy={busy} onClick={() => void call('cancel')} />
        ) : null}

        {offersRunningAbandon(run, cancelOffersAbandon) ? (
          <AbandonButton busy={busy} onClick={() => void call('abandon')} />
        ) : null}

        {run.status === 'failed' || abandonableWait ? (
          <>
            {canResume ? <ResumeButton busy={busy} onClick={() => void call('resume')} /> : null}
            <AbandonButton busy={busy} onClick={() => void call('abandon')} />
          </>
        ) : null}

        <RerunAction run={run} />

        <ActionFeedback notice={notice} error={error} resumeRefused={resumeRefused} />
      </div>
    </div>
  );
}

function offersResume(run: Run): boolean {
  return (
    (run.status === 'failed' && run.resumeRefusal === null) || run.attention?.kind === 'usage_limit'
  );
}

function isContinueEligible(run: Run): run is Run & { projectId: string } {
  return (
    run.projectId !== null &&
    run.workflow !== '' &&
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
  const canRerun =
    run.projectId !== null &&
    run.workflow !== '' &&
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
      This run {workflowEnding(run) === null ? `is ${run.status}` : 'was ended by the workflow'}.
      Choose a project to start a new run.
    </span>
  ) : null;
}
