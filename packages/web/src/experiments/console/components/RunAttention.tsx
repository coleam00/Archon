import type { ReactElement } from 'react';
import { ApprovalContext } from './ApprovalContext';
import { ApprovalPanel } from './ApprovalPanel';
import { AttentionAnswerPanel, isLegacyAttention } from './AttentionAnswerPanel';
import { OperatorPauseHint } from './OperatorPauseHint';
import { OwnerObservationHint } from './OwnerObservationHint';
import { ToolCallAttentionSection } from './ToolCallAttentionSection';
import type { Run } from '../primitives/run';
import { useRunActions, type RunActions } from '../lib/use-run-actions';
import { ActionFeedback } from './RunActionButtons';
import { StuckRunActions, StuckRunReason } from './StuckRunActions';
import { SubRunsBlock } from './SubRunsBlock';
import { useStuckRun } from '../lib/use-stuck-run';

type RunWait = NonNullable<Run['wait']>;
type AttentionWait = Extract<NonNullable<Run['attention']>, { kind: 'attention' }>;

function AttentionActionButtons({
  attention,
  actions,
}: {
  attention: AttentionWait;
  actions: RunActions;
}): ReactElement {
  const { busy, error, notice, resumeRefused, call } = actions;
  return (
    <span className="flex flex-wrap items-center gap-2">
      {isLegacyAttention(attention) && resumeRefused?.closed !== true ? (
        <button
          type="button"
          onClick={event => {
            event.stopPropagation();
            void call('resume');
          }}
          disabled={busy !== null}
          className="rounded bg-warning/15 px-2 py-1 font-semibold text-warning hover:bg-warning/25 disabled:opacity-50"
        >
          {busy === 'resume' ? 'Resuming…' : 'Resume'}
        </button>
      ) : null}
      <button
        type="button"
        onClick={event => {
          event.stopPropagation();
          void call('abandon');
        }}
        disabled={busy !== null}
        className="rounded px-2 py-1 text-text-secondary hover:bg-surface-hover hover:text-text-primary disabled:opacity-50"
      >
        {busy === 'abandon' ? 'Abandoning…' : 'Abandon'}
      </button>
      <ActionFeedback notice={notice} error={error} resumeRefused={resumeRefused} />
    </span>
  );
}

function AttentionRows({
  run,
  attention,
  actions,
}: {
  run: Run;
  attention: AttentionWait;
  actions: RunActions;
}): ReactElement {
  return (
    <>
      <span className="font-mono text-text-tertiary">needs</span>
      <span className="text-text-secondary">{attention.message}</span>
      <span className="font-mono text-text-tertiary">answer</span>
      <span className="flex flex-col gap-1">
        <AttentionAnswerPanel run={run} attention={attention} />
        <AttentionActionButtons attention={attention} actions={actions} />
      </span>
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

function WaitPanel({
  run,
  wait,
  actions,
}: {
  run: Run;
  wait: RunWait;
  actions: RunActions;
}): ReactElement {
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
        <AttentionRows run={run} attention={run.attention} actions={actions} />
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

/**
 * Resolved gate awaiting auto-resume — the run is still 'paused' in the DB for the
 * second or so between approve/reject and the executor flipping it to running. Shows
 * a hint instead of stale gate buttons.
 */
function GateResolvedHint({
  gateResolved,
}: {
  gateResolved: NonNullable<Run['gateResolved']>;
}): ReactElement {
  return (
    <div className="mt-2 flex items-center gap-2 rounded border border-border bg-surface-hover/40 px-3 py-2 text-console-12 text-text-secondary">
      <span aria-hidden className="inline-block animate-pulse leading-none">
        ▸
      </span>
      <span>
        {gateResolved === 'approved'
          ? 'Approved — resuming…'
          : 'Rejected — running on-reject rework…'}
      </span>
    </div>
  );
}

/** Paused-run surfaces: the wait cursor, the approval gate, or the resolved-gate hint. */
function PausedRunSection({ run, actions }: { run: Run; actions: RunActions }): ReactElement {
  const paused = run.status === 'paused';
  return (
    <>
      {paused && run.wait != null ? (
        <WaitPanel run={run} wait={run.wait} actions={actions} />
      ) : null}
      {/* The context block shows the actual question the agent asked (pulled from the
          last text event), because the approval node's own `message` is usually just a
          pointer ("answer the questions above"). */}
      {run.attention?.kind === 'awaiting_response' ? (
        <>
          <ApprovalContext run={run} />
          <ApprovalPanel run={run} />
        </>
      ) : null}
      {paused && run.gateResolved != null ? (
        <GateResolvedHint gateResolved={run.gateResolved} />
      ) : null}
    </>
  );
}

/**
 * What an active run needs from its operator, in either run view and whatever "Show
 * details" says: why it is not live, an operator pause, an overdue tool call, and a paused
 * run's wait or gate. Each part renders nothing when it does not apply.
 */
export function RunAttention({ run }: { run: Run }): ReactElement {
  const attentionActions = useRunActions(run);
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
      <PausedRunSection run={run} actions={attentionActions} />
    </>
  );
}
