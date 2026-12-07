/**
 * The attention entries no answer form fits (`AttentionEntry`): a stalled run, a stopped item,
 * a refused or lost start, an overdue wait, an unreadable queued start, due continuations no
 * waker resumes. Each card prints the lines `archon workflow attention` prints for it, next step
 * included, as the server sent them; the commands are selectable text to copy, not buttons.
 */
import type { ReactElement } from 'react';
import { Link } from 'react-router';
import { relativeTime, shortRunId } from '../lib/format';
import { displayItemKey } from '../lib/item-key';
import { runDetailPath, type AttentionEntry } from '../primitives/run';
import { StatusStrip } from './StatusStrip';

/** What a card calls its entry: the nouns the CLI's heading uses. */
const KIND_LABELS: Record<AttentionEntry['kind'], string> = {
  stalled: 'Stalled',
  stopped: 'Stopped',
  refused_start: 'Refused start',
  overdue_wait: 'Overdue wait',
  preparation_lost: 'Preparer gone',
  unreadable_start: 'Unreadable start',
  no_waker: 'No waker',
};

function EntryCard({
  entry,
  showProject,
}: {
  entry: AttentionEntry;
  showProject: boolean;
}): ReactElement {
  return (
    <article
      data-attention-entry={entry.ref}
      className="relative shrink-0 overflow-hidden rounded border border-warning/40 bg-surface"
    >
      <StatusStrip status="paused" />
      <div className="py-3 pl-4 pr-3">
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
          <span className="shrink-0 text-console-10 font-semibold uppercase tracking-console-label text-warning">
            {KIND_LABELS[entry.kind]}
          </span>
          {entry.run === undefined ? null : (
            <>
              <span className="text-sm font-medium text-text-primary">{entry.run.workflow}</span>
              <Link
                className="font-mono text-console-11 text-text-tertiary underline"
                to={runDetailPath({
                  id: entry.run.id,
                  projectId: entry.project?.codebaseId ?? null,
                })}
              >
                {shortRunId(entry.run.id)}
              </Link>
            </>
          )}
          {entry.item === undefined ? null : (
            <>
              <span className="mx-1 h-3 w-px shrink-0 bg-border" aria-hidden />
              <span className="font-mono text-sm text-text-primary">
                {displayItemKey(entry.item.key)}
              </span>
              {entry.item.title == null ? null : (
                <span className="min-w-0 truncate text-sm text-text-secondary">
                  {entry.item.title}
                </span>
              )}
            </>
          )}
          {showProject && entry.project !== null ? (
            <span className="truncate text-console-11 text-text-secondary">
              · {entry.project.name}
            </span>
          ) : null}
          {entry.pausedAt === null ? null : (
            <span className="ml-auto font-mono text-console-11 tabular-nums text-text-tertiary">
              {relativeTime(entry.pausedAt)}
            </span>
          )}
        </div>
        <div className="mt-3 flex flex-col gap-1 select-text">
          {entry.lines.map((line, index) => (
            <p
              // A line can repeat within an entry, and the lines never reorder: its place keys it.
              key={index}
              className="whitespace-pre-wrap break-words font-mono text-console-12 text-text-primary"
            >
              {line}
            </p>
          ))}
        </div>
      </div>
    </article>
  );
}

export function AttentionEntryList({
  entries,
  showProject,
}: {
  entries: readonly AttentionEntry[];
  showProject: boolean;
}): ReactElement {
  return (
    <>
      {entries.map(entry => (
        <EntryCard key={entry.ref} entry={entry} showProject={showProject} />
      ))}
    </>
  );
}
