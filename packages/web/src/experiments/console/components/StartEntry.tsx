/**
 * A start with no run, in the run list: one that waits, or was refused. The state and the lines
 * are the server's. It links nowhere, since there is no run yet; a waiting one gives its place to
 * its run once that exists.
 */
import type { ReactElement } from 'react';
import type { ListedStart } from '../primitives/start';
import { shortRunId } from '../lib/format';
import { statusLabel } from '../lib/run-status';
import { RelativeRunTime } from './RelativeRunTime';

const STATE_LABEL: Record<ListedStart['status'], string> = {
  pending: statusLabel.pending,
  preparing: 'Being prepared',
  queued: 'Queued',
  refused: 'Refused',
  unreadable: 'Cannot be read',
};

const isWrong = ({ status }: ListedStart): boolean =>
  status === 'refused' || status === 'unreadable';

export function StartEntry({
  start,
  showProject,
}: {
  start: ListedStart;
  showProject: boolean;
}): ReactElement {
  const wrong = isWrong(start);
  return (
    <article
      data-start-id={start.id ?? start.receiptId}
      data-start-status={start.status}
      className={`rounded-console-12 border px-4 pb-3.5 pt-3.25 ${wrong ? 'border-error/40 bg-surface' : 'border-warning/50 bg-warning/10'}`}
    >
      <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1 text-console-12 text-text-secondary">
        {start.itemKey !== null ? (
          <span className="break-words font-mono text-console-13 font-semibold text-text-primary">
            {start.itemKey}
          </span>
        ) : null}
        <span className="max-w-full truncate rounded-md border border-border-bright px-1.75 font-mono text-console-11 leading-4.5">
          {start.workflow ?? 'an unreadable workflow'}
        </span>
        <span
          className={`shrink-0 text-console-10 font-semibold uppercase tracking-console-label ${wrong ? 'text-error' : 'text-warning'}`}
        >
          {STATE_LABEL[start.status]}
        </span>
        {showProject && start.project !== null ? (
          <span className="truncate text-console-11 text-text-tertiary">
            · {start.project.name}
          </span>
        ) : null}
        <span className="ml-auto flex items-center gap-2 font-mono text-text-tertiary">
          {start.refusedAt !== null ? (
            <RelativeRunTime at={start.refusedAt} verb="Refused" className="whitespace-nowrap" />
          ) : null}
          {start.id !== null ? <span title={start.id}>{shortRunId(start.id)}</span> : null}
        </span>
      </div>
      <StartLines lines={start.lines} className="mt-1.5" />
    </article>
  );
}

/** What the server says a start waits for, or why it was refused, a line each as sent. */
export function StartLines({
  lines,
  className = '',
}: {
  lines: readonly string[];
  className?: string;
}): ReactElement {
  return (
    <div className={`text-console-12 text-text-secondary ${className}`}>
      {lines.map((line, index) => (
        <p key={index} className="whitespace-pre-wrap break-words">
          {line}
        </p>
      ))}
    </div>
  );
}
