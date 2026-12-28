/**
 * A Needs you page's body and status, for the whole install or one project: the page gives the
 * attention list of its scope, and everything in it is drawn and counted here, so the two pages
 * cannot show or count different things. While the list is first read it shows skeleton rows and
 * never says nothing needs you (#222).
 *
 * It also holds the results of the cards' run actions (`useRunActions`). When an action with a
 * result to show closes its card, the result is shown above the list, until it is dismissed or
 * the page is left. An abandon that left nothing behind has none; one that left cleanup
 * warnings, unreached sub-runs, or a blocked parent shows them there.
 */
import type { ReactElement } from 'react';
import { Link } from 'react-router';
import { useKeptResults, type KeptResult } from '../lib/action-results';
import { shortRunId } from '../lib/format';
import { displayItemKey, inItemFilter } from '../lib/item-key';
import { waitingCount } from '../lib/pending-input';
import { runDetailPath, type RunsAttention } from '../primitives/run';
import { invalidate } from '../store/cache';
import { K } from '../store/keys';
import { EmptyState } from './EmptyState';
import { listedCardKeys, PendingInputList, type PendingInputListProps } from './PendingInputList';
import { ActionFeedback } from './RunActionButtons';

/** The page's status: the read's error, else that it is being read, else how many wait. */
export function waitingStatus(
  attention: RunsAttention | undefined,
  error: Error | undefined
): string {
  if (error !== undefined) return 'Could not be read';
  if (attention === undefined) return 'Reading…';
  const waiting = `${String(waitingCount(attention))} waiting`;
  return attention.degraded.length === 0 ? waiting : `${waiting}, not everything could be read`;
}

/** The final layout's shape while the asks are read: a row block holding two text bars. */
function LoadingRows(): ReactElement {
  return (
    <ul data-needs-loading aria-hidden className="flex flex-col gap-3">
      {[0, 1, 2].map(index => (
        <li
          key={index}
          className="flex flex-col gap-2 rounded-console-12 bg-surface-elevated px-4 py-4 motion-safe:animate-pulse"
        >
          <span className="h-3 w-3/5 rounded bg-surface-hover" />
          <span className="h-3 w-2/5 rounded bg-surface-hover" />
        </li>
      ))}
    </ul>
  );
}

const NONE_LISTED: ReadonlySet<string> = new Set();

export function NeedsYouBody({
  attention,
  error,
  emptyTitle,
  itemFilter = [],
  ...list
}: {
  attention: RunsAttention | undefined;
  error: Error | undefined;
  emptyTitle: string;
  /** The items `attention` was narrowed to (`waitingOn`), none for all of them. */
  itemFilter?: readonly string[];
} & Omit<PendingInputListProps, 'waiting' | 'keep'>): ReactElement | null {
  const listed = attention === undefined ? NONE_LISTED : listedCardKeys(attention);
  const { closed, keep, dismiss } = useKeptResults(listed, attention?.askedAt);
  const incomplete = error !== undefined || (attention?.degraded.length ?? 0) > 0;
  if (attention === undefined && !incomplete) return <LoadingRows />;
  const empty =
    attention === undefined ||
    (waitingCount(attention) === 0 && list.itemAsks.answered.length === 0);
  // A card the filter hides is not listed either, but it has not closed.
  const results = closed.filter(({ card }) => inItemFilter(card, itemFilter));
  return (
    <>
      <ClosedCardResults results={results} showProject={list.showProject} onDismiss={dismiss} />
      {/* An empty list is the answer only when everything was read. */}
      {empty && !incomplete ? <EmptyState title={emptyTitle} /> : null}
      {incomplete ? <IncompleteRead error={error} unread={attention?.degraded ?? []} /> : null}
      {empty ? null : <PendingInputList waiting={attention} keep={keep} {...list} />}
    </>
  );
}

/**
 * What was done on cards that have since closed. It sticks to the top of the page's scroll area,
 * because the card may have been far down the list; `-top-4` takes up that area's `pt-4`, where
 * cards would show above it.
 */
function ClosedCardResults({
  results,
  showProject,
  onDismiss,
}: {
  results: readonly KeptResult[];
  showProject: boolean;
  onDismiss: (cardKey: string) => void;
}): ReactElement | null {
  if (results.length === 0) return null;
  return (
    <ul className="sticky -top-4 z-10 flex max-h-[40%] shrink-0 flex-col gap-2 overflow-y-auto rounded border border-border-bright bg-surface-elevated px-4 py-3">
      {results.map(({ card, run, result }) => (
        <li
          key={card.key}
          data-action-result={card.key}
          className="flex flex-wrap items-center gap-x-3 gap-y-1"
        >
          <span className="text-sm font-medium text-text-primary">{run.workflow}</span>
          <Link
            className="font-mono text-console-11 text-text-tertiary underline"
            to={runDetailPath({ id: run.id, projectId: null })}
          >
            {shortRunId(run.id)}
          </Link>
          {card.item === undefined ? null : (
            <span className="font-mono text-sm text-text-primary">
              {displayItemKey(card.item.key)}
            </span>
          )}
          {showProject && card.projectName !== null ? (
            <span className="truncate text-console-11 text-text-secondary">
              · {card.projectName}
            </span>
          ) : null}
          <ActionFeedback {...result} />
          <button
            type="button"
            onClick={() => {
              onDismiss(card.key);
            }}
            className="ml-auto rounded border border-border px-2 py-0.5 text-console-11 text-text-tertiary hover:border-border-bright hover:bg-surface-hover hover:text-text-primary"
          >
            Dismiss
          </button>
        </li>
      ))}
    </ul>
  );
}

/** Says that something may wait that this page does not show, and reads the list again. */
function IncompleteRead({
  error,
  unread,
}: {
  error: Error | undefined;
  unread: RunsAttention['degraded'];
}): ReactElement {
  const runs = unread.flatMap(report => report.runId ?? []);
  return (
    <div
      role="alert"
      data-incomplete-read
      className="flex flex-wrap items-center gap-3 rounded border border-error/40 bg-surface px-4 py-3 text-sm text-text-primary"
    >
      <p className="min-w-0 flex-1 break-words">
        {error === undefined
          ? `Not everything that may need you could be read${runs.length === 0 ? '' : ` (run ${runs.join(', ')})`}. The server's log says why.`
          : `What needs you could not be read: ${error.message}`}
      </p>
      <button
        type="button"
        onClick={() => invalidate(K.runsAttention)}
        className="rounded border border-border px-3 py-1 text-console-12 hover:bg-surface-hover"
      >
        Try again
      </button>
    </div>
  );
}
