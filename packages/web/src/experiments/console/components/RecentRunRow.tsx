import { useState, type ReactElement } from 'react';
import { useNavigate } from 'react-router';
import { rerunPath } from '../lib/rerun';
import { errorDetail } from '../lib/http';
import { getRun } from '../skills/runs';
import { OriginBadge } from './OriginBadge';
import { RelativeRunTime } from './RelativeRunTime';
import { runDetailPath, runPhaseStart, type Run } from '../primitives/run';
import { shortRunId, formatElapsed, elapsedSince, formatCost } from '../lib/format';
import { useIsDocker, useIdeEnv, openInIde } from '../lib/health';
import { ENDED_BY_WORKFLOW_LABEL, statusTextClass, workflowEnding } from '../lib/run-status';
import { RunOutcomeBadge } from './RunOutcomeBadge';

interface RecentRunRowProps {
  run: Run;
  showProject?: boolean;
  selected?: boolean;
}

const STATUS_GLYPH: Record<string, string> = {
  completed: '●',
  failed: '✕',
  cancelled: '◌',
};

/**
 * Compact row for terminal-state runs (completed / failed / cancelled).
 * Wraps to fit the available feed width.
 *
 * Failed rows keep the error-red glyph and status text so they still catch
 * the eye in a sea of muted completed rows.
 */
export function RecentRunRow({
  run,
  showProject = false,
  selected = false,
}: RecentRunRowProps): ReactElement {
  const navigate = useNavigate();
  const isDocker = useIsDocker();
  const ideEnv = useIdeEnv();
  const [preparingRerun, setPreparingRerun] = useState(false);
  const [rerunError, setRerunError] = useState<string | null>(null);
  const elapsed = formatElapsed(elapsedSince(runPhaseStart(run), run.finishedAt ?? undefined));
  const canOpenIde = !isDocker && run.workingPath !== null && run.workingPath !== '';
  const canRerun =
    run.projectId !== null &&
    run.workflow !== '' &&
    (run.status === 'completed' || run.status === 'failed' || run.status === 'cancelled');
  const glyph = STATUS_GLYPH[run.status] ?? '·';
  const ending = workflowEnding(run);

  const onClick = (): void => {
    navigate(runDetailPath(run));
  };

  const onRerun = (): void => {
    const { projectId } = run;
    if (!canRerun || projectId === null || preparingRerun) return;
    setRerunError(null);
    if (run.suppliedInputs !== undefined) {
      navigate(rerunPath({ ...run, projectId }));
      return;
    }
    setPreparingRerun(true);
    void getRun(run.id)
      .then(detail => {
        navigate(rerunPath({ ...detail.run, projectId }));
      })
      .catch((error: unknown) => {
        setRerunError(errorDetail(error));
      })
      .finally(() => {
        setPreparingRerun(false);
      });
  };

  const renderStatus = (): ReactElement => (
    <span className="flex shrink-0 items-center gap-2.25">
      {run.status === 'failed' ? (
        <span aria-hidden className={`text-console-12 leading-none ${statusTextClass.failed}`}>
          {glyph}
        </span>
      ) : (
        <span
          aria-hidden
          className={`h-2 w-2 shrink-0 rounded-full ${
            run.status === 'completed'
              ? 'bg-success shadow-[0_0_0_3px_color-mix(in_oklch,var(--success),transparent_85%)]'
              : 'bg-text-tertiary'
          }`}
        />
      )}
      <span
        className={`font-mono text-console-11 font-semibold uppercase tracking-wider ${statusTextClass[run.status]}`}
      >
        {ending === null ? run.status : ENDED_BY_WORKFLOW_LABEL.toLowerCase()}
      </span>
      <RunOutcomeBadge outcome={run.outcome} />
    </span>
  );

  const renderRunSummary = (): ReactElement => (
    <>
      <span className="flex min-w-0 flex-1 basis-72 items-baseline gap-2.5">
        {/* Which item this run is for. Rendered whole: an item key is the run's subject,
            and half of one identifies nothing. Absent for a run on no item. */}
        {run.itemKey != null ? (
          <span
            className="min-w-0 break-words font-mono text-console-11 text-text-tertiary"
            title={`On item ${run.itemKey}`}
          >
            {run.itemKey}
          </span>
        ) : null}
        <span className="max-w-[60%] shrink-0 truncate font-mono text-console-13 font-bold text-text-primary">
          {run.workflow}
        </span>
        {run.parentRunId ? (
          <span
            className="shrink-0 rounded-sm border border-border/60 px-1.5 py-px font-mono text-console-10 font-semibold uppercase tracking-wider text-text-tertiary"
            title={`Sub-run of ${shortRunId(run.parentRunId)}`}
          >
            ↳ child
          </span>
        ) : null}
        {run.userMessage !== '' ? (
          <span
            className="min-w-0 truncate text-console-13 text-text-tertiary"
            title={run.userMessage}
          >
            {run.userMessage}
          </span>
        ) : run.startOrigin != null ? (
          <span
            className="min-w-0 truncate text-console-13 text-text-tertiary"
            title={run.startOrigin.text}
          >
            {run.startOrigin.text}
          </span>
        ) : null}
        {/* The reason's first line; the whole reason is in the title and on the run's page. */}
        {ending !== null ? (
          <span
            className="min-w-0 truncate text-console-13 text-text-tertiary"
            title={ending.reason}
          >
            {ending.reason.split('\n', 1)[0]}
          </span>
        ) : null}
      </span>

      {showProject ? (
        <span className="max-w-35 truncate text-console-12 text-text-secondary">
          {run.projectName ?? ''}
        </span>
      ) : null}

      <span className="text-right font-mono text-console-12 text-text-tertiary">
        {shortRunId(run.id)}
      </span>
      <span className="whitespace-nowrap text-right font-mono text-console-12 tabular-nums text-text-secondary">
        {elapsed}
        <RelativeRunTime
          className="ml-2 whitespace-nowrap text-text-tertiary"
          at={run.finishedAt ?? run.startedAt}
          verb={run.finishedAt === null ? 'Started' : 'Ended'}
        />
      </span>
      <span
        className="text-right font-mono text-console-12 tabular-nums text-text-primary"
        title={typeof run.costUsd === 'number' ? 'Reported agent cost; may be partial' : undefined}
      >
        {typeof run.costUsd === 'number'
          ? `Reported cost ${formatCost(run.costUsd)} (may be partial)`
          : ''}
      </span>
    </>
  );

  return (
    <div
      data-run-id={run.id}
      onClick={onClick}
      role="button"
      tabIndex={0}
      onKeyDown={(event): void => {
        if (event.target === event.currentTarget && (event.key === 'Enter' || event.key === ' ')) {
          event.preventDefault();
          onClick();
        }
      }}
      className={`group flex flex-wrap items-center gap-x-3 gap-y-2 border-b border-border/40 px-4.5 py-3.25 transition-colors last:border-b-0 hover:bg-surface-hover ${
        selected ? 'bg-surface-hover ring-2 ring-inset ring-accent-bright/40' : ''
      } cursor-pointer`}
    >
      {renderStatus()}

      {renderRunSummary()}

      {/* trailing: origin + hover actions + CLI */}
      <span className="ml-auto flex items-center justify-end gap-1.5">
        {rerunError !== null ? (
          <span
            role="alert"
            title={rerunError}
            className="max-w-64 truncate font-mono text-console-11 text-error"
          >
            Re-run failed: {rerunError}
          </span>
        ) : null}
        {/* Origin + quick actions reveal on hover; the resting row matches the
            design (status · body · id · duration + end · cost · CLI). */}
        <span className="flex items-center gap-1.5 opacity-0 transition-opacity group-hover:opacity-100">
          <OriginBadge origin={run.origin} />
          {canRerun ? (
            <button
              type="button"
              onClick={e => {
                e.stopPropagation();
                onRerun();
              }}
              disabled={preparingRerun}
              aria-busy={preparingRerun}
              title={
                preparingRerun
                  ? `Preparing ${run.workflow} re-run`
                  : `Rerun ${run.workflow} with its recorded message and inputs`
              }
              aria-label="Rerun"
              className="rounded p-1 text-text-tertiary transition-colors hover:bg-surface-hover hover:text-text-primary disabled:opacity-50"
            >
              <span aria-hidden className="text-console-12 leading-none">
                ↻
              </span>
            </button>
          ) : null}
          {canOpenIde && run.workingPath !== null ? (
            <button
              type="button"
              onClick={e => {
                e.stopPropagation();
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
        </span>
        <button
          type="button"
          onClick={e => {
            e.stopPropagation();
            void navigator.clipboard.writeText(`archon workflow get ${run.id}`);
          }}
          title={`Copy CLI command: archon workflow get ${shortRunId(run.id)}`}
          aria-label="Copy CLI command"
          className="inline-flex items-center gap-1.5 rounded-md border border-border-bright bg-surface-elevated px-2.5 py-1.25 font-mono text-console-11 font-semibold text-text-secondary transition-colors hover:border-accent-bright/50 hover:text-text-primary"
        >
          <span aria-hidden className="text-console-10 leading-none">
            ❯_
          </span>
          CLI
        </button>
      </span>
    </div>
  );
}
