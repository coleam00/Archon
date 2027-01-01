/**
 * A Needs you page's body and status, for the whole install or one project: the page gives the
 * attention list of its scope, and everything in it is drawn and counted here, so the two pages
 * cannot show or count different things. While the list is first read it shows skeleton rows and
 * never says nothing needs you (#222).
 *
 * It also holds the results of the cards' run actions (`useRunActions`). When an action with a
 * result to show closes its card, the result is shown above the list, until it is dismissed or
 * the page is left. An abandon has one only when it left something behind.
 *
 * A run answered in this tab that something else must continue is not listed any more, so what
 * continues it is shown above the list too, until the run moves on.
 */
import type { ReactElement } from 'react';
import { runCard, useKeptResults } from '../lib/action-results';
import { type AnsweredRun, isHeldAtAnswer, useAnsweredRuns } from '../lib/answered-runs';
import { inItemFilter } from '../lib/item-key';
import { waitingCount } from '../lib/pending-input';
import type { RunsAttention } from '../primitives/run';
import * as skill from '../skills';
import { invalidate, useEntity } from '../store/cache';
import { ALL_SCOPE, K } from '../store/keys';
import { AnsweredRunList } from './AnsweredRunNotice';
import { ClosedCardResults } from './ClosedCardResults';
import { EmptyState } from './EmptyState';
import { listedCardKeys, PendingInputList, type PendingInputListProps } from './PendingInputList';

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

/** The runs of the page's scope answered in this tab that still wait for something to continue them. */
function useHeldAnswers(
  projectId: string | undefined,
  stuck: RunsAttention['stuck']
): readonly AnsweredRun[] {
  const answered = useAnsweredRuns().filter(
    ({ run }) =>
      (projectId === undefined || run.projectId === projectId) &&
      // Its stuck card says why nothing moves it and what does.
      !stuck.some(({ runId }) => runId === run.id)
  );
  const { data, error } = useEntity(
    K.activeRuns(projectId ?? ALL_SCOPE),
    () => skill.listActiveRuns(projectId),
    { enabled: answered.length > 0 }
  );
  // When the runs cannot be read, every answer shows: a notice that outlasts its run costs less
  // than a run that stands still unsaid.
  if (data === undefined) return error === undefined ? [] : answered;
  return answered.flatMap(entry => {
    const run = data.runs.find(({ id }) => id === entry.run.id);
    if (run === undefined || !isHeldAtAnswer(run, entry.occurrence)) return [];
    // The run as listed names the project and its item, which the run page's read lacks. A
    // sub-run's row names no item, so it keeps the one it was listed under when it was answered.
    return [{ ...entry, run: { ...run, itemKey: run.itemKey ?? entry.run.itemKey } }];
  });
}

export function NeedsYouBody({
  attention,
  error,
  emptyTitle,
  itemFilter = [],
  projectId,
  ...list
}: {
  attention: RunsAttention | undefined;
  error: Error | undefined;
  emptyTitle: string;
  /** The items `attention` was narrowed to (`waitingOn`), none for all of them. */
  itemFilter?: readonly string[];
  /** The project `attention` was read for, none for the whole install. */
  projectId?: string;
} & Omit<PendingInputListProps, 'waiting' | 'keep'>): ReactElement | null {
  const listed = attention === undefined ? NONE_LISTED : listedCardKeys(attention);
  const { closed, keep, dismiss } = useKeptResults(listed, attention?.askedAt);
  const held = useHeldAnswers(projectId, attention?.stuck ?? []).filter(({ run }) =>
    inItemFilter(runCard(run), itemFilter)
  );
  const incomplete = error !== undefined || (attention?.degraded.length ?? 0) > 0;
  if (attention === undefined && !incomplete) return <LoadingRows />;
  const empty =
    attention === undefined ||
    (waitingCount(attention) === 0 && list.itemAsks.answered.length === 0);
  // A card the filter hides is not listed either, but it has not closed.
  const results = closed.filter(({ card }) => inItemFilter(card, itemFilter));
  return (
    <>
      {/* `-top-4` takes up the scroll area's `pt-4`, where cards would show above it. */}
      <ClosedCardResults
        results={results}
        showProject={list.showProject}
        onDismiss={dismiss}
        className="sticky -top-4"
      />
      <AnsweredRunList answered={held} showProject={list.showProject} />
      {/* An empty list is the answer only when everything was read. */}
      {empty && !incomplete && held.length === 0 ? <EmptyState title={emptyTitle} /> : null}
      {incomplete ? <IncompleteRead error={error} unread={attention?.degraded ?? []} /> : null}
      {empty ? null : <PendingInputList waiting={attention} keep={keep} {...list} />}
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
        onClick={() => invalidate(K.attention)}
        className="rounded border border-border px-3 py-1 text-console-12 hover:bg-surface-hover"
      >
        Try again
      </button>
    </div>
  );
}
