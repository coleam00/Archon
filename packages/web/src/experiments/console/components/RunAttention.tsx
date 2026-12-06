import { useState, type ReactElement } from 'react';
import { ApprovalContext } from './ApprovalContext';
import { ApprovalPanel } from './ApprovalPanel';
import { AttentionAnswerPanel, isLegacyAttention } from './AttentionAnswerPanel';
import { OperatorPauseHint } from './OperatorPauseHint';
import { OwnerObservationHint } from './OwnerObservationHint';
import { ToolCallAttentionSection } from './ToolCallAttentionSection';
import type { Run } from '../primitives/run';
import * as skill from '../skills';
import { invalidate } from '../store/cache';
import { K } from '../store/keys';

type AttentionAction = 'resume' | 'abandon';
type RunWait = NonNullable<Run['wait']>;
type AttentionWait = Extract<NonNullable<Run['attention']>, { kind: 'attention' }>;

interface AttentionActions {
  busy: AttentionAction | null;
  error: string | null;
  resolve: (action: AttentionAction) => Promise<void>;
}

/** Card-lifetime state for the inline resume/abandon buttons of an attention wait. */
function useAttentionActions(runId: string): AttentionActions {
  const [busy, setBusy] = useState<AttentionAction | null>(null);
  const [error, setError] = useState<string | null>(null);

  const resolve = async (action: AttentionAction): Promise<void> => {
    setBusy(action);
    setError(null);
    try {
      if (!runId.startsWith('demo-')) {
        if (action === 'resume') await skill.resumeRun(runId);
        else await skill.abandonRun(runId);
      }
      invalidate('runs');
      invalidate(K.run(runId));
    } catch (error: unknown) {
      setError(error instanceof Error ? error.message : 'Action failed.');
    } finally {
      setBusy(null);
    }
  };

  return { busy, error, resolve };
}

function PromotedWaitPointer({ run }: { run: Run }): ReactElement {
  return (
    <div className="mt-2 rounded border border-warning/25 bg-warning/[0.05] px-3 py-2 text-console-12 text-warning">
      {run.attention?.kind === 'usage_limit'
        ? 'Waiting on a provider limit — see the banner at the top.'
        : run.attention?.kind === 'capacity_wait'
          ? 'Queued for its resource — see the banner at the top.'
          : 'Waiting for your input — see the banner at the top.'}
    </div>
  );
}

function AttentionActionButtons({
  attention,
  actions,
}: {
  attention: AttentionWait;
  actions: AttentionActions;
}): ReactElement {
  const { busy, error, resolve } = actions;
  return (
    <span className="flex flex-wrap items-center gap-2">
      {isLegacyAttention(attention) ? (
        <button
          type="button"
          onClick={event => {
            event.stopPropagation();
            void resolve('resume');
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
          void resolve('abandon');
        }}
        disabled={busy !== null}
        className="rounded px-2 py-1 text-text-secondary hover:bg-surface-hover hover:text-text-primary disabled:opacity-50"
      >
        {busy === 'abandon' ? 'Abandoning…' : 'Abandon'}
      </button>
      {error !== null ? <span className="font-mono text-error">{error}</span> : null}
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
  actions: AttentionActions;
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

function WaitResumeRow({ wait }: { wait: Exclude<RunWait, { kind: 'attention' }> }): ReactElement {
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
  actions: AttentionActions;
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
function PausedRunSection({
  run,
  inputPromoted,
  actions,
}: {
  run: Run;
  inputPromoted: boolean;
  actions: AttentionActions;
}): ReactElement {
  const paused = run.status === 'paused';
  return (
    <>
      {paused && inputPromoted ? <PromotedWaitPointer run={run} /> : null}
      {paused && !inputPromoted && run.wait != null ? (
        <WaitPanel run={run} wait={run.wait} actions={actions} />
      ) : null}
      {/* The context block shows the actual question the agent asked (pulled from the
          last text event), because the approval node's own `message` is usually just a
          pointer ("answer the questions above"). */}
      {!inputPromoted && run.attention?.kind === 'awaiting_response' ? (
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
export function RunAttention({
  run,
  now,
  inputPromoted,
}: {
  run: Run;
  /** The owning card's or row's `useStallClock` sample, shared with its status label. */
  now: number;
  /**
   * Promoted runs show a pointer instead of duplicating the banner's actions.
   * Dismissing the banner restores the inline controls.
   */
  inputPromoted: boolean;
}): ReactElement {
  const attentionActions = useAttentionActions(run.id);
  return (
    <>
      <OwnerObservationHint run={run} className="mt-1" />
      <OperatorPauseHint run={run} className="mt-1" />
      <ToolCallAttentionSection run={run} now={now} />
      <PausedRunSection run={run} inputPromoted={inputPromoted} actions={attentionActions} />
    </>
  );
}
