import { EndStalledTurns } from './EndStalledTurns';
import { StuckRunReason } from './StuckRunActions';
import { ToolCallAttentionSection } from './ToolCallAttentionSection';
import type { ReactElement } from 'react';
import { Link } from 'react-router';
import { RunningDot } from './LiveDot';
import { OwnerObservationHint } from './OwnerObservationHint';
import { OperatorPauseHint } from './OperatorPauseHint';
import { OriginBadge } from './OriginBadge';
import {
  projectPath,
  runDetailPath,
  runPhaseStart,
  type Run,
  type StuckRun,
} from '../primitives/run';
import { shortRunId, formatElapsed, elapsedSince, formatDateTime, ensureUtc } from '../lib/format';
import { useIsDocker, useIdeEnv, openInIde } from '../lib/health';
import { useNow } from '../lib/use-now';
import {
  isRunLive,
  isStalled,
  runElapsedLabel,
  runStatusLabel,
  runTone,
  statusTextClass,
} from '../lib/run-status';
import { ReportedCost, ReportedTokens } from './ReportedCost';
import { RunOutcomeBadge } from './RunOutcomeBadge';
import { StartWaitNote } from './StartWaitNote';

interface RunDetailHeaderProps {
  run: Run;
  /** Set when nothing moves the run: the header then says that in place of its status. */
  stuck?: StuckRun;
  projectName: string;
  projectId: string | undefined;
}

export function RunDetailHeader({
  run,
  stuck,
  projectName,
  projectId,
}: RunDetailHeaderProps): ReactElement {
  const isLive = stuck === undefined && isRunLive(run);
  // Moves the elapsed time and a stall's times, which a run with an unknown owner can show too.
  useNow(isLive || isStalled(run) ? 1000 : null);
  const elapsed = formatElapsed(elapsedSince(runPhaseStart(run), run.finishedAt ?? undefined));
  const isDocker = useIsDocker();
  const ideEnv = useIdeEnv();
  const canOpenIde = !isDocker && run.workingPath !== null && run.workingPath !== '';

  const copyRunId = async (): Promise<void> => {
    try {
      await navigator.clipboard.writeText(run.id);
    } catch {
      /* ignore */
    }
  };

  return (
    <header className="relative sticky top-0 z-10 flex flex-wrap items-center gap-x-4 gap-y-2 bg-surface px-6 py-3">
      {/* Brand thread along the bottom edge — anchors the detail view. */}
      <span
        aria-hidden
        className="brand-bar pointer-events-none absolute inset-x-0 bottom-0 h-px opacity-60"
      />

      {/* Breadcrumb */}
      <div className="flex items-center gap-2 font-mono text-console-12">
        <Link
          to={projectId === undefined ? '/console' : projectPath(projectId)}
          className="text-text-tertiary transition-colors hover:text-text-primary"
        >
          {projectName}
        </Link>
        <span aria-hidden className="text-text-tertiary">
          /
        </span>
        <button
          type="button"
          onClick={() => void copyRunId()}
          className="flex items-center gap-1 font-semibold transition-opacity hover:opacity-80"
          title="Copy full run id"
        >
          <span className="brand-text">{shortRunId(run.id)}</span>
          <span aria-hidden className="font-mono text-console-10 text-text-tertiary">
            ⧉
          </span>
        </button>
      </div>

      <div className="mx-1 h-4 w-px bg-border" aria-hidden />

      <RunStatusPill run={run} stuck={stuck} live={isLive} />
      <StartWaitNote run={run} />

      <ToolCallAttentionSection run={run} />
      {/* Kept mounted when the stall clears, so the answer to a request stays readable. */}
      <div className="w-full px-4 text-xs text-warning empty:hidden">
        <EndStalledTurns
          key={run.id}
          runId={run.id}
          stalled={isStalled(run)}
          readRun={() => Promise.resolve(run)}
        />
      </div>
      <RunOutcomeBadge outcome={run.outcome} terminalRecord={run.terminalRecord} />

      {/* Workflow name */}
      <span className="text-sm font-medium text-text-primary">{run.workflow}</span>

      {/* Origin */}
      <OriginBadge origin={run.origin} />

      {/* Timing, cost, tokens and IDE */}
      <div className="ml-auto flex flex-wrap items-center gap-x-3 gap-y-1">
        <ReportedCost
          cost={run.cost}
          className="font-mono text-console-12 tabular-nums text-text-secondary"
        />
        <ReportedTokens
          tokens={run.tokens}
          className="font-mono text-console-12 tabular-nums text-text-secondary"
        />
        <span className="font-mono text-console-12 tabular-nums text-text-tertiary">
          {runElapsedLabel(run, elapsed)}
        </span>
        <span className="font-mono text-console-12 text-text-tertiary">
          Started <time dateTime={ensureUtc(run.startedAt)}>{formatDateTime(run.startedAt)}</time>
        </span>
        {run.activePhaseStartedAt != null ? (
          <span className="font-mono text-console-12 text-text-tertiary">
            Last started{' '}
            <time dateTime={ensureUtc(run.activePhaseStartedAt)}>
              {formatDateTime(run.activePhaseStartedAt)}
            </time>
          </span>
        ) : null}
        {run.finishedAt !== null ? (
          <span className="font-mono text-console-12 text-text-tertiary">
            Finished{' '}
            <time dateTime={ensureUtc(run.finishedAt)}>{formatDateTime(run.finishedAt)}</time>
          </span>
        ) : null}
        {canOpenIde && run.workingPath !== null ? (
          <button
            type="button"
            onClick={() => {
              if (run.workingPath !== null) openInIde(run.workingPath, ideEnv);
            }}
            title={`Open ${run.workingPath} in IDE`}
            aria-label="Open in IDE"
            className="rounded p-1 text-text-tertiary transition-colors hover:bg-surface-hover hover:text-text-primary"
          >
            <span aria-hidden className="font-mono text-console-12 leading-none">
              ↗
            </span>
          </button>
        ) : null}
      </div>

      {stuck === undefined ? (
        <OwnerObservationHint run={run} className="w-full" />
      ) : (
        <StuckRunReason stuck={stuck} />
      )}
      <OperatorPauseHint run={run} className="w-full" />

      {/* Provenance sub-row: the input that started this run. `w-full` forces its
          own line in the flex-wrap header.
          TODO(#1882): add a "from chat →" link back to the originating
          conversation once the console chat route supports deep-linking. */}
      <RunLineage run={run} />

      {run.userMessage !== '' ? (
        <div className="flex w-full min-w-0 items-baseline gap-2 text-console-12">
          <span className="shrink-0 font-mono text-text-tertiary">input</span>
          <span className="truncate font-mono text-text-secondary" title={run.userMessage}>
            {run.userMessage}
          </span>
        </div>
      ) : null}
    </header>
  );
}

function RunStatusPill({
  run,
  stuck,
  live,
}: Pick<RunDetailHeaderProps, 'run' | 'stuck'> & { live: boolean }): ReactElement {
  const tone = stuck === undefined ? runTone(run) : 'failed';
  return (
    <div className="flex items-center gap-2">
      {stuck === undefined ? (
        <RunStatusDot run={run} live={live} />
      ) : (
        <span aria-hidden className="h-2 w-2 rounded-full bg-error" />
      )}
      <span
        className={`text-console-11 font-semibold uppercase tracking-console-label ${statusTextClass[tone]}`}
      >
        {stuck?.label ?? runStatusLabel(run)}
      </span>
    </div>
  );
}

/** The runs this one is tied to: the run that started it, and those before and after it. */
function RunLineage({ run }: { run: Run }): ReactElement | null {
  const fromRunId = run.continuedFromRunId ?? null;
  const parentRunId = run.parentRunId ?? null;
  const adopters = run.adoptedBy ?? [];
  if (parentRunId === null && fromRunId === null && adopters.length === 0) return null;
  return (
    <div className="flex w-full min-w-0 flex-wrap items-center gap-x-4 gap-y-1 font-mono text-console-11">
      {parentRunId !== null ? (
        <span className="flex items-center gap-1.5 text-text-tertiary">
          <span>Sub-run of</span>
          <Link
            to={runDetailPath({ id: parentRunId, projectId: run.projectId })}
            className="text-accent-bright underline-offset-2 hover:underline"
          >
            {shortRunId(parentRunId)}
          </Link>
        </span>
      ) : null}
      {fromRunId !== null ? (
        <span className="flex items-center gap-1.5 text-text-tertiary">
          <span>Continued from</span>
          <Link
            to={runDetailPath({ id: fromRunId, projectId: run.projectId })}
            className="text-accent-bright underline-offset-2 hover:underline"
          >
            {shortRunId(fromRunId)}
          </Link>
        </span>
      ) : null}
      {adopters.length > 0 ? (
        <span className="flex flex-wrap items-center gap-1.5 text-text-tertiary">
          <span>Continued by</span>
          {adopters.map(adopterId => (
            <Link
              key={adopterId}
              to={runDetailPath({ id: adopterId, projectId: run.projectId })}
              className="text-accent-bright underline-offset-2 hover:underline"
            >
              {shortRunId(adopterId)}
            </Link>
          ))}
        </span>
      ) : null}
    </div>
  );
}

function RunStatusDot({ run, live }: { run: Run; live: boolean }): ReactElement {
  const tone = runTone(run);
  const isRunning = tone === 'running';
  const isPaused = tone === 'paused';
  return isRunning ? (
    <RunningDot live={live} />
  ) : isPaused ? (
    <span aria-hidden className="h-2.5 w-2.5 animate-pulse rounded-full bg-warning" />
  ) : (
    <span
      aria-hidden
      className={`h-2 w-2 rounded-full ${
        run.status === 'failed'
          ? 'bg-error'
          : run.status === 'completed'
            ? 'bg-success'
            : 'bg-text-tertiary'
      }`}
    />
  );
}
