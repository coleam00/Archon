import type { ReactElement } from 'react';
import { useNavigate } from 'react-router';
import { rerunPath } from '../lib/rerun';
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
  const elapsed = formatElapsed(elapsedSince(runPhaseStart(run), run.finishedAt ?? undefined));
  const canOpen = !run.id.startsWith('demo-');
  const canOpenIde =
    !isDocker && run.workingPath !== null && run.workingPath !== '' && !run.id.startsWith('demo-');
  const canRerun =
    run.projectId !== null &&
    run.workflow !== '' &&
    !run.id.startsWith('demo-') &&
    (run.status === 'completed' || run.status === 'failed' || run.status === 'cancelled');
  const glyph = STATUS_GLYPH[run.status] ?? '·';
  const ending = workflowEnding(run);

  const onClick = (): void => {
    if (canOpen) navigate(runDetailPath(run));
  };

  const onRerun = (): void => {
    if (!canRerun || run.projectId === null) return;
    navigate(rerunPath({ ...run, projectId: run.projectId }));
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
      role={canOpen ? 'button' : undefined}
      tabIndex={canOpen ? 0 : undefined}
      onKeyDown={
        canOpen
          ? (event): void => {
              if (
                event.target === event.currentTarget &&
                (event.key === 'Enter' || event.key === ' ')
              ) {
                event.preventDefault();
                onClick();
              }
            }
          : undefined
      }
      className={`group flex flex-wrap items-center gap-x-3 gap-y-2 border-b border-border/40 px-4.5 py-3.25 transition-colors last:border-b-0 hover:bg-surface-hover ${
        selected ? 'bg-surface-hover ring-2 ring-inset ring-accent-bright/40' : ''
      } ${canOpen ? 'cursor-pointer' : ''}`}
    >
      {renderStatus()}

      {renderRunSummary()}

      {/* trailing: origin + hover actions + CLI */}
      <span className="ml-auto flex items-center justify-end gap-1.5">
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
              title={`Rerun ${run.workflow} with the same message`}
              aria-label="Rerun"
              className="rounded p-1 text-text-tertiary transition-colors hover:bg-surface-hover hover:text-text-primary"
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
          className="inline-flex items-center gap-1.5 rounded-md border bg-surface-elevated px-2.5 py-1.25 font-mono text-console-11 font-semibold text-text-secondary transition-colors hover:border-accent-bright/50 hover:text-text-primary"
          // Inline because the console scope's wildcard border-color rule
          // repaints Tailwind border utilities (see theme.css).
          style={{ borderColor: 'var(--border-bright)' }}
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
