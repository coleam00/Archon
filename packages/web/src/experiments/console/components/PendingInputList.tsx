import type { ReactElement } from 'react';
import { Link } from 'react-router';
import { StatusStrip } from './StatusStrip';
import { OriginBadge } from './OriginBadge';
import { RunActionBar } from './RunActionBar';
import { AttentionAnswerPanel } from './AttentionAnswerPanel';
import { AttentionEntryList, entryCard } from './AttentionEntryList';
import { AskRows, type AskName } from './AskRows';
import { StuckRunActions, StuckRunReason } from './StuckRunActions';
import type { ItemAsks } from './ItemAsksSection';
import { CardResults, type ActedCard, type KeepResult } from '../lib/action-results';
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

export interface PendingInputListProps {
  /** What waits, of every kind but the asks, which `itemAsks` holds. */
  waiting: Pick<RunsAttention, 'runs' | 'stuck' | 'entries'>;
  showProject: boolean;
  /** Holds what a card's actions did, for when the card leaves the list. */
  keep: KeepResult;
  itemAsks: ItemAsks;
  nameOf?: (ask: ItemAsk) => AskName;
  openSingleAsk?: boolean;
}

const itemOf = (key: string | null | undefined): { key: string } | undefined =>
  key == null ? undefined : { key };

/** A stuck run's card, as its actions' results name it. */
const stuckCard = ({ runId, itemKey, projectName }: StuckRun): ActedCard => ({
  key: runId,
  item: itemOf(itemKey),
  projectName,
});

/** A waiting run's card, as its actions' results name it. */
const waitingCard = ({ id, itemKey, projectName }: Run): ActedCard => ({
  key: id,
  item: itemOf(itemKey),
  projectName: projectName ?? null,
});

/** The key of every card that can hold a run's actions, as the cards report their results under. */
export function listedCardKeys({
  runs,
  stuck,
  entries,
}: PendingInputListProps['waiting']): ReadonlySet<string> {
  const cards = [...entries.map(entryCard), ...stuck.map(stuckCard), ...runs.map(waitingCard)];
  return new Set(cards.map(card => card.key));
}

/** What waits on the operator, one card each: both Needs you pages draw it. */
export function PendingInputList({
  waiting: { runs, stuck, entries },
  showProject,
  keep,
  itemAsks,
  nameOf,
  openSingleAsk,
}: PendingInputListProps): ReactElement {
  return (
    <>
      <AttentionEntryList entries={entries} showProject={showProject} keep={keep} />
      {stuck.map(run => (
        <CardResults key={run.runId} card={stuckCard(run)} keep={keep}>
          <StuckRunCard stuck={run} showProject={showProject} />
        </CardResults>
      ))}
      {runs.map(run => (
        <CardResults key={run.id} card={waitingCard(run)} keep={keep}>
          <PendingInputCard run={run} showProject={showProject} />
        </CardResults>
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
}

function PendingInputCard({ run, showProject }: PendingInputCardProps): ReactElement {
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
        ) : null}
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
