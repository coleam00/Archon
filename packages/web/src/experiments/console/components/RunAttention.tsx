import type { ReactElement } from 'react';
import { AnsweredRunNotice } from './AnsweredRunNotice';
import { AttentionAnswerPanel } from './AttentionAnswerPanel';
import { OperatorPauseHint } from './OperatorPauseHint';
import { OwnerObservationHint } from './OwnerObservationHint';
import { ToolCallAttentionSection } from './ToolCallAttentionSection';
import type { Run } from '../primitives/run';
import { offeredEndings, useRunActions } from '../lib/use-run-actions';
import { AbandonButton, ActionFeedback, CancelButton } from './RunActionButtons';
import { StuckRunActions, StuckRunReason } from './StuckRunActions';
import { SubRunsBlock } from './SubRunsBlock';
import { useStuckRun } from '../lib/use-stuck-run';

type RunWait = NonNullable<Run['wait']>;
type AttentionWait = Extract<NonNullable<Run['attention']>, { kind: 'attention' }>;

function AttentionRows({ run, attention }: { run: Run; attention: AttentionWait }): ReactElement {
  return (
    <>
      <span className="font-mono text-text-tertiary">needs</span>
      <span className="text-text-secondary">{attention.message}</span>
      <span className="font-mono text-text-tertiary">answer</span>
      <AttentionAnswerPanel run={run} attention={attention} />
    </>
  );
}

function WaitResumeRow({
  wait,
}: {
  wait: Exclude<RunWait, { kind: 'attention' | 'children' }>;
}): ReactElement {
  return (
    <>
      <span className="font-mono text-text-tertiary">
        {wait.kind === 'event' ? 'deadline' : 'resume'}
      </span>
      <span className="font-mono text-text-secondary">
        {new Date(wait.resumeAt).toLocaleString()}
      </span>
    </>
  );
}

function WaitPanel({ run, wait }: { run: Run; wait: RunWait }): ReactElement {
  return (
    <div className="mt-2 grid grid-cols-[auto_1fr] gap-x-3 gap-y-0.5 rounded border border-warning/25 bg-warning/[0.05] px-3 py-2 text-console-12">
      <span className="font-mono text-text-tertiary">node</span>
      <span className="font-mono text-text-primary">{wait.nodeId}</span>
      {wait.kind === 'event' && wait.event !== undefined ? (
        <>
          <span className="font-mono text-text-tertiary">event</span>
          <span className="font-mono text-text-primary">{wait.event}</span>
        </>
      ) : null}
      {run.attention?.kind === 'attention' ? (
        <AttentionRows run={run} attention={run.attention} />
      ) : wait.kind === 'children' ? (
        <>
          <span className="font-mono text-text-tertiary">waits on</span>
          <SubRunsBlock childRunIds={wait.childRunIds} projectId={run.projectId} />
        </>
      ) : wait.kind !== 'attention' ? (
        <WaitResumeRow wait={wait} />
      ) : null}
    </div>
  );
}

/** Paused-run surface: the wait the run sits at. */
function PausedRunSection({ run }: { run: Run }): ReactElement | null {
  return run.status === 'paused' && run.wait != null ? (
    <WaitPanel run={run} wait={run.wait} />
  ) : null;
}

/**
 * How a paused run can be ended. It sits outside the wait panel, which goes away once the run
 * is asked to stop, so what the server answered stays on the card.
 */
function PausedRunEndings({ run }: { run: Run }): ReactElement | null {
  const { busy, error, notice, cancelOffersAbandon, resumeRefused, call } = useRunActions(run);
  const { cancel, abandon } = offeredEndings(run, cancelOffersAbandon);
  if (!cancel && !abandon && notice === null && error === null) return null;
  return (
    <div className="mt-2 flex flex-wrap items-center gap-2">
      {cancel ? <CancelButton busy={busy} onClick={() => void call('cancel')} /> : null}
      {abandon ? <AbandonButton busy={busy} onClick={() => void call('abandon')} /> : null}
      <ActionFeedback notice={notice} error={error} resumeRefused={resumeRefused} />
    </div>
  );
}

/**
 * What an active run needs from its operator, in either run view and whatever "Show
 * details" says: why it is not live, an operator pause, an overdue tool call, a paused run's
 * wait, what continues it once answered, and the actions that end it. Each part renders nothing
 * when it does not apply.
 */
export function RunAttention({ run }: { run: Run }): ReactElement {
  // A run nothing moves says why and offers what does, as on Needs you; its stored wait would
  // promise a resume that will not come.
  const stuck = useStuckRun(run);
  if (stuck !== undefined)
    return (
      <div className="mt-2 flex flex-col gap-2">
        <StuckRunReason stuck={stuck} />
        <StuckRunActions stuck={stuck} />
      </div>
    );
  return (
    <>
      <OwnerObservationHint run={run} className="mt-1" />
      <OperatorPauseHint run={run} className="mt-1" />
      <ToolCallAttentionSection run={run} />
      <PausedRunSection run={run} />
      <AnsweredRunNotice run={run} className="mt-2" />
      {run.status === 'paused' ? <PausedRunEndings run={run} /> : null}
    </>
  );
}
