/** What moves a run nothing else moves (`StuckRun`): the same steps on Needs you and its page. */
import type { ReactElement } from 'react';
import { useRunActions } from '../lib/use-run-actions';
import type { StuckRun } from '../primitives/run';
import { AbandonButton, ActionFeedback, ResumeButton } from './RunActionButtons';

export function StuckRunActions({
  stuck,
}: {
  stuck: Pick<StuckRun, 'runId' | 'workflow' | 'resumable'>;
}): ReactElement {
  const { busy, error, notice, resumeRefused, call } = useRunActions({
    id: stuck.runId,
    workflow: stuck.workflow,
  });
  return (
    <div className="flex flex-wrap items-center gap-2.75">
      {stuck.resumable && resumeRefused?.closed !== true ? (
        <ResumeButton busy={busy} onClick={() => void call('resume')} />
      ) : null}
      <AbandonButton busy={busy} onClick={() => void call('abandon')} />
      <ActionFeedback notice={notice} error={error} resumeRefused={resumeRefused} />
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
