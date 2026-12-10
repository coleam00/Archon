/**
 * The attention entries no answer form fits (`AttentionEntry`): a stalled run, a stopped item,
 * a refused or lost start, an overdue wait, an unreadable queued start, due continuations no
 * waker resumes. A stall's card shows its open calls and the run page's action on them; a
 * stopped item's says why it stopped, links the run and gives the command that moves it on; a
 * failed run's that stopped no item says why it failed and offers resume and abandon. Every
 * other card prints the lines `archon workflow attention` prints for it, next step included, as
 * the server sent them; the commands are selectable text to copy, not buttons.
 */
import type { ReactElement } from 'react';
import { Link } from 'react-router';
import { relativeTime, shortRunId } from '../lib/format';
import { STALLED_LABEL } from '../lib/run-status';
import { stopReason, stopSteps } from '../lib/stop-reason';
import { useNow } from '../lib/use-now';
import * as skill from '../skills';
import { EndStalledTurns } from './EndStalledTurns';
import { displayItemKey } from '../lib/item-key';
import {
  runDetailPath,
  type AttentionEntry,
  type RunFailedEntry,
  type StalledEntry,
  type StoppedEntry,
} from '../primitives/run';
import { StatusStrip } from './StatusStrip';
import { StuckRunActions } from './StuckRunActions';
import { ago, callText } from './ToolCallAttentionSection';

/** What a card calls its entry: the nouns the CLI's heading uses. */
const KIND_LABELS: Record<AttentionEntry['kind'], string> = {
  stalled: STALLED_LABEL,
  stopped: 'Stopped',
  run_failed: 'Run failed',
  refused_start: 'Refused start',
  overdue_wait: 'Overdue wait',
  preparation_lost: 'Preparer gone',
  unreadable_start: 'Unreadable start',
  usage_limited_start: 'Held for a usage limit',
  no_waker: 'No waker',
  unread_trigger_files: 'Unread trigger files',
};

/** Where a run stalled, what is still open, and the action that ends its stalled turns. */
function StallBody({ stall }: { stall: StalledEntry['stall'] }): ReactElement {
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
        readRun={async () => (await skill.getRun(run.id)).run}
      />
    </div>
  );
}

/** Why a failed run needs someone; with an unknown outcome a restart would not close it. */
function failedReason(
  workflow: string,
  failed: NonNullable<StoppedEntry['stop']['failed']> | RunFailedEntry['failure']['failed']
): string {
  const what = `${workflow} failed${failed.error === null ? '' : `: ${failed.error}`}`;
  if (failed.outcomeUnknown === undefined) return what;
  const nodes = failed.outcomeUnknown.join(', ');
  return `${what}. The outcome${nodes === '' ? '' : ` of ${nodes}`} is unknown: check what it did, then resume or abandon it on its page.`;
}

function StopBody({ entry }: { entry: StoppedEntry }): ReactElement {
  const { stop } = entry;
  const { workflow, outcome } = stop.stoppedIn;
  return (
    <div className="mt-3 flex flex-col gap-2 text-sm text-text-primary">
      <p className="whitespace-pre-wrap break-words">
        {stop.failed === undefined
          ? stopReason(
              stop,
              stop.cancelled === true
                ? `${workflow} was cancelled`
                : `${workflow} ended${outcome === null ? '' : ` (${outcome})`}`
            )
          : failedReason(workflow, stop.failed)}
      </p>
      {stopSteps(entry).map(step => (
        <StepLine key={step.command} {...step} />
      ))}
    </div>
  );
}

/** A step only a terminal can take, its command selectable to copy. */
function StepLine({ does, command }: { does: string; command: string }): ReactElement {
  return (
    <p className="text-console-12 text-text-secondary">
      {does}: <code className="select-text break-words text-text-primary">{command}</code>
    </p>
  );
}

/** Why a run failed that stopped no item, and what clears it. */
function RunFailedBody({
  failure: { failedIn, failed, restart, resumable },
  onItem,
}: {
  failure: RunFailedEntry['failure'];
  onItem: boolean;
}): ReactElement {
  return (
    <div className="mt-3 flex flex-col gap-2 text-sm text-text-primary">
      <p className="whitespace-pre-wrap break-words">{failedReason(failedIn.workflow, failed)}</p>
      <p>
        {onItem
          ? 'No stop on the item shows this failure, and no other step on it clears it.'
          : 'It ran on no item, so nothing else shows this failure.'}
      </p>
      <StuckRunActions stuck={{ runId: failedIn.runId, workflow: failedIn.workflow, resumable }} />
      {restart === 'record' ? (
        <StepLine
          does="Or start it again from its record"
          command={`archon workflow run --supersedes ${failedIn.runId}`}
        />
      ) : (
        <p className="text-console-12 text-text-secondary">
          Or start it again with a new event its binding matches: it ran on a pull request's head,
          which a restart from its record cannot read.
        </p>
      )}
    </div>
  );
}

/** The server's own text for an entry, its commands selectable to copy. */
function TextLines({ lines }: { lines: readonly string[] }): ReactElement {
  return (
    <div className="mt-3 flex flex-col gap-1 select-text">
      {lines.map((line, index) => (
        <p
          // A line can repeat within an entry, and the lines never reorder: its place keys it.
          key={index}
          className="whitespace-pre-wrap break-words font-mono text-console-12 text-text-primary"
        >
          {line}
        </p>
      ))}
    </div>
  );
}

/** The run a card is about, for the kinds that name one. */
function entryRun(entry: AttentionEntry): { id: string; workflow: string } | undefined {
  if (entry.kind === 'stalled') return entry.stall.run;
  if (entry.kind === 'run_failed')
    return { id: entry.failure.failedIn.runId, workflow: entry.failure.failedIn.workflow };
  if (entry.kind !== 'stopped') return undefined;
  return { id: entry.stop.stoppedIn.runId, workflow: entry.stop.stoppedIn.workflow };
}

function EntryCard({
  entry,
  showProject,
}: {
  entry: AttentionEntry;
  showProject: boolean;
}): ReactElement {
  const run = entryRun(entry);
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
          {run === undefined ? null : (
            <>
              <span className="text-sm font-medium text-text-primary">{run.workflow}</span>
              <Link
                className="font-mono text-console-11 text-text-tertiary underline"
                to={runDetailPath({
                  id: run.id,
                  projectId: entry.project?.codebaseId ?? null,
                })}
              >
                {shortRunId(run.id)}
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
        {entry.kind === 'stalled' ? (
          <StallBody stall={entry.stall} />
        ) : entry.kind === 'stopped' ? (
          <StopBody entry={entry} />
        ) : entry.kind === 'run_failed' ? (
          <RunFailedBody failure={entry.failure} onItem={entry.item !== undefined} />
        ) : (
          <TextLines lines={entry.lines} />
        )}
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
