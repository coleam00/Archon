/**
 * A Needs you page's body and status, for the whole install or one project: the page gives the
 * attention list of its scope, and everything in it is drawn and counted here, so the two pages
 * cannot show or count different things. While the list is first read it shows skeleton rows and
 * never says nothing needs you (#222).
 */
import type { ReactElement } from 'react';
import { waitingCount } from '../lib/pending-input';
import type { RunsAttention } from '../primitives/run';
import { invalidate } from '../store/cache';
import { K } from '../store/keys';
import { EmptyState } from './EmptyState';
import { PendingInputList, type PendingInputListProps } from './PendingInputBanner';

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

export function NeedsYouBody({
  attention,
  error,
  emptyTitle,
  ...list
}: {
  attention: RunsAttention | undefined;
  error: Error | undefined;
  emptyTitle: string;
} & Omit<PendingInputListProps, 'waiting' | 'onDismiss'>): ReactElement | null {
  const incomplete = error !== undefined || (attention?.degraded.length ?? 0) > 0;
  if (attention === undefined && !incomplete) return <LoadingRows />;
  const empty =
    attention === undefined ||
    (waitingCount(attention) === 0 && list.itemAsks.answered.length === 0);
  // An empty list is the answer only when everything was read.
  if (empty && !incomplete) return <EmptyState title={emptyTitle} />;
  return (
    <>
      {incomplete ? <IncompleteRead error={error} unread={attention?.degraded ?? []} /> : null}
      {empty ? null : <PendingInputList waiting={attention} {...list} />}
    </>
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
