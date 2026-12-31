/** What moves a run nothing else moves (`StuckRun`): the same steps on Needs you and its page. */
import type { ReactElement } from 'react';
import { useRunActions } from '../lib/use-run-actions';
import type { StuckRun } from '../primitives/run';
import { AbandonButton, ActionFeedback, RestartButton, ResumeButton } from './RunActionButtons';

type RunMove = StuckRun['moves'][number];

/** A button for each move of a stuck run that the server can make. */
export function StuckRunActions({ stuck }: { stuck: StuckRun }): ReactElement {
  const actions = stuck.moves.flatMap(({ via, action }) =>
    // A start is executed only on its host, so there is no button for it.
    via === 'server' && action !== 'execute' ? [action] : []
  );
  return <RunButtons run={stuck} actions={actions} />;
}

/**
 * The buttons for `actions` on a run nothing else moves. A second click on Restart starts
 * nothing: the server answers it with the restart already open.
 */
export function RunButtons({
  run,
  actions,
}: {
  run: Pick<StuckRun, 'runId' | 'workflow'>;
  actions: readonly ('resume' | 'restart' | 'abandon')[];
}): ReactElement {
  const { busy, error, notice, resumeRefused, restarted, call } = useRunActions({
    id: run.runId,
    workflow: run.workflow,
  });
  return (
    <div className="flex flex-wrap items-center gap-2.75">
      {actions.includes('resume') && resumeRefused?.closed !== true ? (
        <ResumeButton busy={busy} onClick={() => void call('resume')} />
      ) : null}
      {actions.includes('restart') ? (
        <RestartButton busy={busy} onClick={() => void call('restart')} />
      ) : null}
      {actions.includes('abandon') ? (
        <AbandonButton busy={busy} onClick={() => void call('abandon')} />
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

/**
 * A stopped item's actions: restart its run from its record (`restartable`), with resume offered
 * first when it failed and can be resumed (`resumable`). Once a restart is made, resume is not
 * offered: it would run beside the restart.
 */
export function StoppedRunActions({
  run,
  resumable = false,
  restartable = true,
}: {
  run: Pick<StuckRun, 'runId' | 'workflow'>;
  resumable?: boolean;
  restartable?: boolean;
}): ReactElement {
  const { busy, error, notice, resumeRefused, restarted, call } = useRunActions({
    id: run.runId,
    workflow: run.workflow,
  });
  return (
    <div className="flex flex-wrap items-center gap-2.75">
      {resumable && restarted === null && resumeRefused?.closed !== true ? (
        <ResumeButton busy={busy} onClick={() => void call('resume')} />
      ) : null}
      {restartable ? <RestartButton busy={busy} onClick={() => void call('restart')} /> : null}
      <ActionFeedback
        notice={notice}
        error={error}
        resumeRefused={resumeRefused}
        restarted={restarted}
      />
    </div>
  );
}

/** What leads the command of a move that a terminal makes. */
const AT_TERMINAL: Record<RunMove['action'], string> = {
  execute: 'Start it with',
  resume: 'On the machine that has its container, resume it with',
  abandon: 'End it with',
};

/** Why the run is stuck, and the command of each move that only a terminal can make. */
export function StuckRunReason({ stuck }: { stuck: StuckRun }): ReactElement {
  return (
    <p className="w-full break-words text-sm text-text-primary first-letter:uppercase">
      {stuck.reason}.
      {stuck.moves
        .filter(({ via }) => via === 'terminal')
        .map(({ action, command }) => (
          <span key={action}>
            {' '}
            {AT_TERMINAL[action]} <span className="select-text break-all font-mono">{command}</span>
          </span>
        ))}
    </p>
  );
}
