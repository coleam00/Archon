/**
 * The attention entries no answer form fits (`AttentionEntry`): a stalled run, a stopped item,
 * a refused or lost start, an overdue wait, an unreadable queued start, due continuations no
 * waker resumes. A stall's card shows its open calls and the run page's action on them. Every
 * other card prints the lines `archon workflow attention` prints for it, next step included, as
 * the server sent them; the commands are selectable text to copy, not buttons.
 */
import type { ReactElement } from 'react';
import { Link } from 'react-router';
import { relativeTime, shortRunId } from '../lib/format';
import { STALLED_LABEL } from '../lib/run-status';
import { useNow } from '../lib/use-now';
import * as skill from '../skills';
import { EndStalledTurns } from './EndStalledTurns';
import { displayItemKey } from '../lib/item-key';
import { runDetailPath, type AttentionEntry } from '../primitives/run';
import { StatusStrip } from './StatusStrip';
import { ago, callText } from './ToolCallAttentionSection';

/** What a card calls its entry: the nouns the CLI's heading uses. */
const KIND_LABELS: Record<AttentionEntry['kind'], string> = {
  stalled: STALLED_LABEL,
  stopped: 'Stopped',
  refused_start: 'Refused start',
  overdue_wait: 'Overdue wait',
  preparation_lost: 'Preparer gone',
  unreadable_start: 'Unreadable start',
  no_waker: 'No waker',
};

/** Where a run stalled, what is still open, and the action that ends its stalled turns. */
function StallBody({ stall }: { stall: NonNullable<AttentionEntry['stall']> }): ReactElement {
  useNow(30_000);
  const { run, quietSince, calls } = stall;
  return (
    <div className="mt-3 flex flex-col gap-1 text-console-12 text-text-primary">
      <p>
        <span className="font-mono">{run.node}</span> has made no progress for {ago(quietSince)}.
        Still open:
      </p>
      <ul className="flex flex-col gap-1">
        {calls.map(call => (
          <li key={call.toolCallId} className="break-words">
            <span className="font-mono">{callText(call)}</span>
            <span className="text-text-secondary"> · running {ago(call.startedAt)}</span>
          </li>
        ))}
      </ul>
      <EndStalledTurns
        runId={run.id}
        stalled
        // The action covers the run's other stalled streams too, which other cards show.
        readCalls={async () => (await skill.getRun(run.id)).run.toolCallAttention ?? []}
      />
    </div>
  );
}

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
          {entry.stall === undefined ? null : (
            <>
              <span className="text-sm font-medium text-text-primary">
                {entry.stall.run.workflow}
              </span>
              <Link
                className="font-mono text-console-11 text-text-tertiary underline"
                to={runDetailPath({
                  id: entry.stall.run.id,
                  projectId: entry.project?.codebaseId ?? null,
                })}
              >
                {shortRunId(entry.stall.run.id)}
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
        {entry.stall === undefined ? null : <StallBody stall={entry.stall} />}
        <div className="mt-3 flex flex-col gap-1 select-text empty:hidden">
          {(entry.stall === undefined ? entry.lines : []).map((line, index) => (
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
