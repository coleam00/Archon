import type { ReactElement } from 'react';
import { Link } from 'react-router';
import { StatusStrip } from './StatusStrip';
import { OriginBadge } from './OriginBadge';
import { ApprovalContext } from './ApprovalContext';
import { RunActionBar } from './RunActionBar';
import { AttentionAnswerPanel } from './AttentionAnswerPanel';
import { ApprovalPanel } from './ApprovalPanel';
import { AttentionEntryList } from './AttentionEntryList';
import { AskRows, type AskName } from './AskRows';
import { StuckRunActions, StuckRunReason } from './StuckRunActions';
import type { ItemAsks } from './ItemAsksSection';
import { displayItemKey } from '../lib/item-key';
import {
  runDetailPath,
  type ItemAsk,
  type Run,
  type RunsAttention,
  type StuckRun,
} from '../primitives/run';
import { shortRunId, formatElapsed, elapsedSince } from '../lib/format';
import { runStatusLabel } from '../lib/run-status';

interface PendingInputBannerProps {
  /** Paused runs awaiting user input, already filtered to non-dismissed. */
  runs: Run[];
  /** Runs nothing moves until someone resumes, starts or abandons them. */
  stuck?: StuckRun[];
  /** Show the project name on each card (true on the All-projects view). */
  showProject: boolean;
  onDismiss: (runId: string) => void;
  /** Asks completed runs left on items; they have no run card of their own. */
  itemAsks: ItemAsks;
}

export interface PendingInputListProps {
  /** What waits, of every kind but the asks, which `itemAsks` holds. */
  waiting: Pick<RunsAttention, 'runs' | 'stuck' | 'entries'>;
  showProject: boolean;
  /**
   * Hides a paused run's card for this session. Only the banner offers it: a Needs you page
   * shows everything its count counts.
   */
  onDismiss?: (runId: string) => void;
  itemAsks: ItemAsks;
  nameOf?: (ask: ItemAsk) => AskName;
  openSingleAsk?: boolean;
}

/**
 * Pinned above the feed regardless of its filters and pagination. While promoted
 * here, a run's feed card collapses its action panel to avoid duplicate forms.
 * Dismissal lasts only for this occurrence in the current browser session.
 *
 * The banner scrolls inside a bounded height: a card is several hundred pixels
 * tall, so an unbounded list pushes the feed and the draft card off screen.
 */
export function PendingInputBanner({
  runs,
  stuck = [],
  showProject,
  onDismiss,
  itemAsks,
}: PendingInputBannerProps): ReactElement | null {
  if (
    runs.length === 0 &&
    stuck.length === 0 &&
    itemAsks.asks.length === 0 &&
    itemAsks.answered.length === 0
  )
    return null;

  return (
    <div className="flex max-h-[45%] shrink-0 flex-col border-b border-warning/25 bg-warning/[0.04] py-3">
      <div className="mb-2 flex shrink-0 items-center gap-2 px-6">
        <span aria-hidden className="text-console-13 leading-none text-warning">
          ⚠
        </span>
        <span className="text-console-10 font-semibold uppercase tracking-console-display text-warning">
          Needs your input
        </span>
        <span className="font-mono text-console-11 tabular-nums text-warning/70">
          {runs.length + stuck.length + itemAsks.asks.length}
        </span>
      </div>
      <div className="flex min-h-0 flex-col gap-2 overflow-y-auto px-6">
        <PendingInputList
          waiting={{ runs, stuck, entries: [] }}
          showProject={showProject}
          onDismiss={onDismiss}
          itemAsks={itemAsks}
        />
      </div>
    </div>
  );
}

/** What waits on the operator, one card each: the banner's list and both Needs you pages'. */
export function PendingInputList({
  waiting: { runs, stuck, entries },
  showProject,
  onDismiss,
  itemAsks,
  nameOf,
  openSingleAsk,
}: PendingInputListProps): ReactElement {
  return (
    <>
      <AttentionEntryList entries={entries} showProject={showProject} />
      {stuck.map(run => (
        <StuckRunCard key={run.runId} stuck={run} showProject={showProject} />
      ))}
      {runs.map(run => (
        <PendingInputCard key={run.id} run={run} showProject={showProject} onDismiss={onDismiss} />
      ))}
      <AskRows
        itemAsks={itemAsks}
        showProject={showProject}
        nameOf={nameOf}
        openSingleAsk={openSingleAsk}
      />
    </>
  );
}

interface PendingInputCardProps {
  run: Run;
  showProject: boolean;
  onDismiss?: (runId: string) => void;
}

function PendingInputCard({ run, showProject, onDismiss }: PendingInputCardProps): ReactElement {
  const elapsed = formatElapsed(elapsedSince(run.startedAt));

  return (
    <article
      data-pending-run-id={run.id}
      className="relative shrink-0 overflow-hidden rounded border border-warning/40 bg-surface"
    >
      <StatusStrip status="paused" />
      <div className="py-3 pl-4 pr-3">
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
          <span
            aria-hidden
            className="h-2.5 w-2.5 shrink-0 animate-pulse rounded-full bg-warning"
          />
          <span className="shrink-0 text-console-10 font-semibold uppercase tracking-console-label text-warning">
            {runStatusLabel(run)}
          </span>
          <span className="mx-1 h-3 w-px shrink-0 bg-border" aria-hidden />
          <span className="text-sm font-medium text-text-primary">{run.workflow}</span>
          <span className="font-mono text-console-11 text-text-tertiary">{shortRunId(run.id)}</span>
          {showProject && run.projectName !== null ? (
            <span className="truncate text-console-11 text-text-secondary">
              · {run.projectName}
            </span>
          ) : null}
          <div className="ml-auto flex items-center gap-3">
            <OriginBadge origin={run.origin} />
            <span className="font-mono text-console-11 tabular-nums text-text-tertiary">
              {elapsed}
            </span>
            {onDismiss === undefined ? null : (
              <button
                type="button"
                onClick={() => {
                  onDismiss(run.id);
                }}
                title="Hide until next load — the run stays paused"
                className="rounded border border-border px-2 py-0.5 text-console-11 text-text-tertiary transition-colors hover:border-border-bright hover:bg-surface-hover hover:text-text-primary"
              >
                Dismiss
              </button>
            )}
          </div>
        </div>

        {/* Several runs of one workflow ask the same question; the input tells them apart. */}
        {run.userMessage !== '' ? (
          <div className="mt-2 flex min-w-0 items-baseline gap-2 text-console-12">
            <span className="shrink-0 font-mono text-text-tertiary">input</span>
            <span className="truncate font-mono text-text-secondary" title={run.userMessage}>
              {run.userMessage}
            </span>
          </div>
        ) : null}

        {run.attention?.kind === 'attention' ? (
          <>
            <p className="mt-3 whitespace-pre-wrap text-sm text-text-primary">
              {run.attention.message}
            </p>
            <AttentionAnswerPanel run={run} attention={run.attention} />
            <RunActionBar run={run} />
          </>
        ) : run.attention?.kind === 'usage_limit' ? (
          <>
            <p className="mt-3 text-sm text-text-primary">
              Node <span className="font-mono">{run.attention.nodeId}</span> hit a provider usage or
              rate limit. The run continues by itself at{' '}
              {new Date(run.attention.resumeAt).toLocaleString()}.
            </p>
            <RunActionBar run={run} />
          </>
        ) : (
          <>
            <ApprovalContext run={run} />
            <ApprovalPanel run={run} />
          </>
        )}
      </div>
    </article>
  );
}

/** A run nothing moves until someone acts: why, what it holds, and what moves it. */
function StuckRunCard({
  stuck,
  showProject,
}: {
  stuck: StuckRun;
  showProject: boolean;
}): ReactElement {
  return (
    <article
      data-stuck-run-id={stuck.runId}
      className="relative shrink-0 overflow-hidden rounded border border-error/40 bg-surface"
    >
      <StatusStrip status="failed" />
      <div className="flex flex-col gap-3 py-3 pl-4 pr-3">
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
          <span className="shrink-0 text-console-10 font-semibold uppercase tracking-console-label text-error">
            {stuck.label}
          </span>
          <span className="mx-1 h-3 w-px shrink-0 bg-border" aria-hidden />
          <span className="text-sm font-medium text-text-primary">{stuck.workflow}</span>
          <Link
            className="font-mono text-console-11 text-text-tertiary underline"
            to={runDetailPath({ id: stuck.runId, projectId: stuck.projectId })}
          >
            {shortRunId(stuck.runId)}
          </Link>
          {stuck.itemKey === null ? null : (
            <>
              <span className="mx-1 h-3 w-px shrink-0 bg-border" aria-hidden />
              <span className="font-mono text-sm text-text-primary">
                {displayItemKey(stuck.itemKey)}
              </span>
            </>
          )}
          {showProject && stuck.projectName !== null ? (
            <span className="truncate text-console-11 text-text-secondary">
              · {stuck.projectName}
            </span>
          ) : null}
        </div>
        <StuckRunReason stuck={stuck} />
        <StuckRunActions stuck={stuck} />
      </div>
    </article>
  );
}
