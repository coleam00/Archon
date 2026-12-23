/** What moves a run nothing else moves (`StuckRun`): the same steps on Needs you and its page. */
import type { ReactElement } from 'react';
import { useRunActions } from '../lib/use-run-actions';
import type { StuckRun } from '../primitives/run';
import { AbandonButton, ActionFeedback, RestartButton, ResumeButton } from './RunActionButtons';

/**
 * Resume, restart and abandon for a run nothing else moves. Restart is offered where the run's
 * entry offers a restart from its record (`restartable`), and once per card: a second click
 * would start a second run.
 */
export function StuckRunActions({
  stuck,
  restartable = false,
}: {
  stuck: Pick<StuckRun, 'runId' | 'workflow' | 'resumable'>;
  restartable?: boolean;
}): ReactElement {
  const { busy, error, notice, resumeRefused, restarted, call } = useRunActions({
    id: stuck.runId,
    workflow: stuck.workflow,
  });
  return (
    <div className="flex flex-wrap items-center gap-2.75">
      {stuck.resumable && resumeRefused?.closed !== true ? (
        <ResumeButton busy={busy} onClick={() => void call('resume')} />
      ) : null}
      {restartable && restarted === null ? (
        <RestartButton busy={busy} onClick={() => void call('restart')} />
      ) : null}
      <AbandonButton busy={busy} onClick={() => void call('abandon')} />
      <ActionFeedback
        notice={notice}
        error={error}
        resumeRefused={resumeRefused}
        restarted={restarted}
      />
    </div>
  );
}

/**
 * A stopped item's actions: restart its run from its record, with resume offered first when the
 * run's error says to fix and then resume it (`resumeAfterFix`). Once a restart is made, neither
 * is offered.
 */
export function StoppedRunActions({
  run,
  resumeAfterFix = false,
}: {
  run: Pick<StuckRun, 'runId' | 'workflow'>;
  resumeAfterFix?: boolean;
}): ReactElement {
  const { busy, error, notice, resumeRefused, restarted, call } = useRunActions({
    id: run.runId,
    workflow: run.workflow,
  });
  return (
    <div className="flex flex-wrap items-center gap-2.75">
      {resumeAfterFix && restarted === null && resumeRefused?.closed !== true ? (
        <ResumeButton busy={busy} onClick={() => void call('resume')} />
      ) : null}
      {restarted === null ? (
        <RestartButton busy={busy} onClick={() => void call('restart')} />
      ) : null}
      <ActionFeedback
        notice={notice}
        error={error}
        resumeRefused={resumeRefused}
        restarted={restarted}
      />
    </div>
  );
}

/** Why the run is stuck, and the command for a step only a terminal can take. */
export function StuckRunReason({ stuck }: { stuck: StuckRun }): ReactElement {
  return (
    <p className="w-full break-words text-sm text-text-primary first-letter:uppercase">
      {stuck.reason}
      {stuck.command === null ? null : (
        <>
          {' '}
          Start it with <span className="select-text break-all font-mono">{stuck.command}</span>
        </>
      )}
    </p>
  );
}
