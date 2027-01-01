import type { ReactElement } from 'react';
import { Link, useNavigate } from 'react-router';
import { shortRunId } from '../lib/format';
import { restartName, restartReplacing } from '../lib/open-restart';
import { continuePath, rerunPath } from '../lib/rerun';
import { offeredEndings, useRunActions, type RunAction } from '../lib/use-run-actions';
import { runDetailPath, type Run } from '../primitives/run';
import { TextLines } from './AttentionEntryList';
import {
  AbandonButton,
  ActionFeedback,
  CancelButton,
  PauseButton,
  RestartButton,
  ResumeButton,
} from './RunActionButtons';
import { extractStructuredReturnEntries } from './RunReturnDetails';

interface RunActionBarProps {
  run: Run;
}

/**
 * Sticky bottom action bar. Contents are state-sensitive:
 *   running   → Pause, until a pause is requested · Cancel; neither once it is stopping.
 *               A sub-run gets a link to its parent run instead of Pause
 *   paused    → Cancel, whatever it waits for, until it is asked to stop; Resume too for a
 *               provider-limit wait (it continues by itself, Resume tries sooner);
 *               AttentionAnswerPanel answers attention waits
 *   either    → Abandon once a cancel was refused and the server named abandon as the next
 *               step, or when it reports the owner unreachable: that is how the operator
 *               releases a run whose process is gone. A paused run at a question or a
 *               provider limit offers it from the start (`offeredEndings`)
 *   failed    → Resume · Abandon · Re-run. A run the server says cannot be resumed
 *               (`resumeRefusal`) has no Resume: its page says why and the way on in the server's
 *               words, and has Restart there when that is the way on (`refusedResume`). Nor is
 *               there a Resume while a restart of the run is open: the bar names
 *               that restart, with the command to withdraw it while it waits
 *   completed → Re-run when the run has a project
 *   cancelled → Re-run
 * A paused run with no action left keeps the bar while it has a message: a cancel's answer
 * must outlive the refetch that shows the run stopping.
 */
export function RunActionBar({ run }: RunActionBarProps): ReactElement | null {
  const { busy, error, notice, cancelOffersAbandon, resumeRefused, restarted, call } =
    useRunActions(run);

  const endings = offeredEndings(run, cancelOffersAbandon);
  const silent = notice === null && error === null;
  if (run.status === 'paused' && !endings.cancel && !endings.abandon && silent) return null;
  // An attention wait is answered in its own panel; only one paused before answers
  // existed still continues with a bare resume.
  const canResume = offersResume(run) && resumeRefused?.closed !== true;

  return (
    <div className="sticky bottom-0 border-t border-border bg-surface px-7.5 py-3.5">
      {run.refusedResume ? (
        <div className="mb-2.75">
          <TextLines lines={run.refusedResume.lines} />
        </div>
      ) : null}
      <OpenRestartNote run={run} />
      <div className="flex flex-wrap items-center gap-2.75">
        <PauseAction run={run} busy={busy} onPause={() => void call('pause')} />

        {endings.cancel ? <CancelButton busy={busy} onClick={() => void call('cancel')} /> : null}
        {canResume ? <ResumeButton busy={busy} onClick={() => void call('resume')} /> : null}
        {run.refusedResume?.restartable ? (
          <RestartButton primary busy={busy} onClick={() => void call('restart')} />
        ) : null}
        {endings.abandon ? (
          <AbandonButton busy={busy} onClick={() => void call('abandon')} />
        ) : null}

        <RerunAction run={run} />

        <ActionFeedback
          notice={notice}
          error={error}
          resumeRefused={resumeRefused}
          restarted={restarted}
        />
      </div>
    </div>
  );
}

/**
 * Pause, or where to find it: the server refuses every pause of a sub-run. The link goes to the
 * parent, which the console knows; a parent that is a sub-run itself says the same on its page.
 */
function PauseAction({
  run,
  busy,
  onPause,
}: {
  run: Run;
  busy: RunAction | null;
  onPause: () => void;
}): ReactElement | null {
  if (run.status !== 'running' || run.stopping === true) return null;
  if (run.parentRunId)
    return (
      <span className="text-console-12 text-text-tertiary">
        Only the root run can be paused.{' '}
        <Link
          to={runDetailPath({ id: run.parentRunId, projectId: run.projectId })}
          title={run.parentRunId}
          className="underline hover:text-text-primary"
        >
          Open parent run {shortRunId(run.parentRunId)}
        </Link>
      </span>
    );
  return run.operatorPause?.state === 'requested' ? null : (
    <PauseButton busy={busy} onClick={onPause} />
  );
}

function offersResume(run: Run): boolean {
  return (
    (run.status === 'failed' &&
      run.resumeRefusal === null &&
      restartReplacing(run) === undefined) ||
    run.attention?.kind === 'usage_limit'
  );
}

/** Which restart does a failed run's work now, and how to drop one that still waits. */
function OpenRestartNote({ run }: RunActionBarProps): ReactElement | null {
  const open = restartReplacing(run);
  if (open === undefined) return null;
  const name = <span className="select-text break-all font-mono">{restartName(open)}</span>;
  return (
    <p className="mb-2.75 text-console-12 text-text-secondary">
      {open.withdrawCommand !== undefined ? (
        // Not a link: no run has a queued restart's id until its start is admitted.
        <>
          Its restart ({name}) waits to start. To drop it:{' '}
          <span className="select-text break-all font-mono">{open.withdrawCommand}</span>
        </>
      ) : (
        <>
          Its restart,{' '}
          {open.runId === null ? (
            name
          ) : (
            <Link
              to={runDetailPath({ id: open.runId, projectId: run.projectId })}
              className="underline hover:text-text-primary"
            >
              {name}
            </Link>
          )}
          , is under way.
        </>
      )}
    </p>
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
    <span className="text-console-12 text-text-tertiary">Choose a project to start a new run.</span>
  ) : null;
}
