/**
 * The attention entries no answer form fits (`AttentionEntry`): a stalled run, a sub-run on
 * another machine, a stopped item, a failed run, a refused or lost start, an overdue wait, an unreadable queued start, work that
 * waits for a waker while none passes. A stall's card shows its open calls and the run page's
 * action on them. Every other card prints the lines `archon workflow attention` prints for it,
 * next step included, as the server sent them, its commands selectable text to copy. A stopped
 * item's and a failed run's card also link the run and offer the steps their text names as
 * buttons: a stopped item's restart, with resume first when the run's error says to fix and
 * resume it, and a failed run's resume, restart and abandon. A refused restart's card offers
 * that restart again as a button.
 */
import type { ReactElement } from 'react';
import { Link } from 'react-router';
import { CardResults, type ActedCard, type KeepResult } from '../lib/action-results';
import { relativeTime, shortRunId } from '../lib/format';
import { STALLED_LABEL } from '../lib/run-status';
import { useNow } from '../lib/use-now';
import * as skill from '../skills';
import { EndStalledTurns } from './EndStalledTurns';
import { displayItemKey } from '../lib/item-key';
import {
  ELSEWHERE_LABEL,
  runDetailPath,
  type AttentionEntry,
  type RefusedStartEntry,
  type RunFailedEntry,
  type StalledEntry,
  type StoppedEntry,
} from '../primitives/run';
import { StatusStrip } from './StatusStrip';
import { RunButtons, StoppedRunActions } from './StuckRunActions';
import { ago, callText } from './ToolCallAttentionSection';

/** What a card calls its entry: the nouns the CLI's heading uses. */
const KIND_LABELS: Record<AttentionEntry['kind'], string> = {
  stalled: STALLED_LABEL,
  owner_elsewhere: ELSEWHERE_LABEL,
  stopped: 'Stopped',
  run_failed: 'Run failed',
  refused_start: 'Refused start',
  overdue_wait: 'Overdue wait',
  preparation_lost: 'Preparer gone',
  unreadable_start: 'Unreadable start',
  undrained_start: 'Undrained start',
  unmet_hold: 'Wait needs someone',
  drain_failed: 'Drain failed',
  usage_limited_start: 'Held for a usage limit',
  no_waker: 'No waker',
  unread_trigger_files: 'Unread trigger files',
  overdue_clock: 'Clock time not started',
  wake_job_failing: 'Wake job fails',
  event_sources: 'Event sources',
  container_leaked: 'Container left behind',
  processes_left: 'Processes left behind',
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

/** The server's own text for an entry, its commands selectable to copy. */
export function TextLines({ lines }: { lines: readonly string[] }): ReactElement {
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

/** A failed run's text, then the resume, restart and abandon it allows. */
function RunFailedBody({ entry }: { entry: RunFailedEntry }): ReactElement {
  const { runId, workflow } = entry.failedIn;
  return (
    <>
      <TextLines lines={entry.lines} />
      <div className="mt-2">
        <RunButtons
          run={{ runId, workflow }}
          actions={[
            ...(entry.resumable ? (['resume'] as const) : []),
            ...(entry.restart === 'record' ? (['restart'] as const) : []),
            'abandon',
          ]}
        />
      </div>
    </>
  );
}

/** A stopped item's text, then the resume and restart buttons in the order the text names them. */
function StoppedBody({ entry }: { entry: StoppedEntry }): ReactElement {
  return (
    <>
      <TextLines lines={entry.lines} />
      {entry.restartable || entry.resumable ? (
        <div className="mt-2">
          <StoppedRunActions
            run={entry.stoppedIn}
            resumable={entry.resumable}
            restartable={entry.restartable}
          />
        </div>
      ) : null}
    </>
  );
}

/** A refused start's text, then, for a refused restart, that restart again. */
function RefusedStartBody({ entry }: { entry: RefusedStartEntry }): ReactElement {
  return (
    <>
      <TextLines lines={entry.lines} />
      {entry.restartOf === undefined ? null : (
        <div className="mt-2">
          <StoppedRunActions run={entry.restartOf} />
        </div>
      )}
    </>
  );
}

/** What a card draws under its header, by its kind. */
function EntryBody({ entry }: { entry: AttentionEntry }): ReactElement {
  switch (entry.kind) {
    case 'stalled':
      return <StallBody stall={entry.stall} />;
    case 'run_failed':
      return <RunFailedBody entry={entry} />;
    case 'stopped':
      return <StoppedBody entry={entry} />;
    case 'refused_start':
      return <RefusedStartBody entry={entry} />;
    default:
      return <TextLines lines={entry.lines} />;
  }
}

/** What a card calls its entry, with how often a timer that failed more than once did. */
function kindLabel(entry: AttentionEntry): string {
  const label = KIND_LABELS[entry.kind];
  const count = entry.kind === 'run_failed' ? (entry.timer?.count ?? 1) : 1;
  return count === 1 ? label : `${label} ${String(count)} times`;
}

/** The run a card is about, for the kinds that name one. */
function entryRun(entry: AttentionEntry): { id: string; workflow: string } | undefined {
  if (entry.kind === 'stalled') return entry.stall.run;
  if (entry.kind === 'run_failed')
    return { id: entry.failedIn.runId, workflow: entry.failedIn.workflow };
  if (entry.kind === 'owner_elsewhere') return entry.run;
  if (entry.kind !== 'stopped') return undefined;
  return { id: entry.stoppedIn.runId, workflow: entry.stoppedIn.workflow };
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
            {kindLabel(entry)}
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
        <EntryBody entry={entry} />
      </div>
    </article>
  );
}

/**
 * What keeps a card mounted across reads. A refused restart refused again is listed under its
 * new receipt's ref, so it is keyed by the run it restarts: a new key would remount the card
 * and drop the outcome its Restart just showed.
 */
function cardKey(entry: AttentionEntry): string {
  return entry.kind === 'refused_start' && entry.restartOf !== undefined
    ? `restart:${entry.restartOf.runId}`
    : entry.ref;
}

/** An entry's card, as its actions' results name it. */
export function entryCard(entry: AttentionEntry): ActedCard {
  return { key: cardKey(entry), item: entry.item, projectName: entry.project?.name ?? null };
}

export function AttentionEntryList({
  entries,
  showProject,
  keep,
}: {
  entries: readonly AttentionEntry[];
  showProject: boolean;
  keep: KeepResult;
}): ReactElement {
  return (
    <>
      {entries.map(entry => (
        <CardResults key={cardKey(entry)} card={entryCard(entry)} keep={keep}>
          <EntryCard entry={entry} showProject={showProject} />
        </CardResults>
      ))}
    </>
  );
}
