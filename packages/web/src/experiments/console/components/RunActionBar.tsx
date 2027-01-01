import type { ReactElement } from 'react';
import { Link, useNavigate } from 'react-router';
import { shortRunId } from '../lib/format';
import { continuePath, rerunPath } from '../lib/rerun';
import { openStartName, whoseRestart } from '../lib/run-repair';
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
 *               there a Resume while something does the run's work again or waits to (`repair`):
 *               a run or start that supersedes it, or an open restart, of it or of a run of the
 *               same failure. The bar names it, with the command to withdraw one that waits.
 *               Resume returns once that run fails or is cancelled, or what waits is withdrawn.
 *               Once nothing is left to do for the failure (`failureClosed`), the bar says so in
 *               the server's words and has no Resume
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
  // The lines of a run that cannot be resumed already say when its failure is closed.
  const said = run.refusedResume?.lines ?? (run.failureClosed ? [run.failureClosed] : []);

  return (
    <div className="sticky bottom-0 border-t border-border bg-surface px-7.5 py-3.5">
      {said.length > 0 ? (
        <div className="mb-2.75">
          <TextLines lines={said} />
        </div>
      ) : null}
      <RepairNote run={run} />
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
    (run.status === 'failed' && run.resumeRefusal === null && !run.repair && !run.failureClosed) ||
    run.attention?.kind === 'usage_limit'
  );
}

/** What does a failed run's work again, and how to drop a start or restart that still waits. */
function RepairNote({ run: { id, repair } }: RunActionBarProps): ReactElement | null {
  if (!repair) return null;
  return (
    <p className="mb-2.75 text-console-12 text-text-secondary">
      {repair.by === 'run' ? (
        <>
          Run <RepairingRun runId={repair.runId} /> is doing this run&apos;s work again.
        </>
      ) : repair.by === 'start' ? (
        <WaitingNote
          what="A superseding start"
          name={openStartName(repair.start)}
          withdrawCommand={repair.start.withdrawCommand}
        />
      ) : repair.restart.withdrawCommand !== undefined ? (
        <WaitingNote
          what={whoseRestart(id, repair)}
          name={openStartName(repair.restart)}
          withdrawCommand={repair.restart.withdrawCommand}
        />
      ) : (
        <>
          {whoseRestart(id, repair)},{' '}
          {repair.restart.runId === null ? (
            <span className="select-text break-all font-mono">{openStartName(repair.restart)}</span>
          ) : (
            <RepairingRun runId={repair.restart.runId} />
          )}
          , is under way.
        </>
      )}
    </p>
  );
}

/** Names a start without a link: no run has its id until it is admitted. */
function WaitingNote(start: { what: string; name: string; withdrawCommand: string }): ReactElement {
  return (
    <>
      {start.what} (<span className="select-text break-all font-mono">{start.name}</span>) waits to
      start. To drop it:{' '}
      <span className="select-text break-all font-mono">{start.withdrawCommand}</span>
    </>
  );
}

/** Links the run without a project: a run can supersede one of another project. */
function RepairingRun({ runId }: { runId: string }): ReactElement {
  return (
    <Link
      to={runDetailPath({ id: runId, projectId: null })}
      className="select-text break-all font-mono underline hover:text-text-primary"
    >
      {runId}
    </Link>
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
