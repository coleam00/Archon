/**
 * A Needs you page's body and status, for the whole install or one project: the page gives the
 * attention list of its scope, and everything in it is drawn and counted here, so the two pages
 * cannot show or count different things. While the list is first read it shows skeleton rows and
 * never says nothing needs you (#222).
 */
import type { ReactElement } from 'react';
import { waitingCount } from '../lib/pending-input';
import type { RunsAttention } from '../primitives/run';
import { EmptyState } from './EmptyState';
import { PendingInputList, type PendingInputListProps } from './PendingInputBanner';

/** The page's status: the read's error, else that it is being read, else how many wait. */
export function waitingStatus(
  attention: RunsAttention | undefined,
  error: Error | undefined
): string {
  if (error !== undefined) return error.message;
  return attention === undefined ? 'Reading…' : `${String(waitingCount(attention))} waiting`;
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
  if (attention === undefined) return error === undefined ? <LoadingRows /> : null;
  if (waitingCount(attention) === 0 && list.itemAsks.answered.length === 0)
    return error === undefined ? <EmptyState title={emptyTitle} /> : null;
  return <PendingInputList waiting={attention} {...list} />;
}
