import type { ReactElement } from 'react';
import { Link } from 'react-router';
import {
  isHeldAtAnswer,
  useAnsweredRuns,
  type AnsweredRun,
  type OpenContinuation,
} from '../lib/answered-runs';
import { shortRunId } from '../lib/format';
import { displayItemKey } from '../lib/item-key';
import { runDetailPath, type Run } from '../primitives/run';

const NOTICE_CLASS =
  'rounded border border-warning/40 bg-warning/[0.06] px-3 py-2 text-console-12 text-text-primary';

/** Commands exactly as the server sent them, each on its own line and selected by one click. */
function Commands({ commands }: { commands: readonly string[] }): ReactElement {
  return (
    <div className="my-1 flex flex-col items-start gap-1">
      {commands.map(command => (
        <code key={command} className="select-all break-all rounded bg-surface px-1.5 py-0.5">
          {command}
        </code>
      ))}
    </div>
  );
}

/** The console's words for what the server says must happen before an answered run goes on. */
function ContinuationText({ continuation }: { continuation: OpenContinuation }): ReactElement {
  switch (continuation.kind) {
    case 'not_scheduled':
      return (
        <>
          <p>
            Your answer is recorded, but nothing continues the run yet: no waker runs on this
            install. Continue this run with
          </p>
          <Commands commands={[continuation.resumeCommand]} />
          <p>or start a waker, which continues every run that is due, with one of</p>
          <Commands commands={continuation.wakeWith} />
        </>
      );
    case 'waker_unknown':
      return (
        <>
          <p>
            Your answer is recorded. Whether a waker continues the run cannot be known here. If it
            stays paused, continue it with
          </p>
          <Commands commands={[continuation.resumeCommand]} />
          <p>or start a waker, which continues every run that is due, with one of</p>
          <Commands commands={continuation.wakeWith} />
        </>
      );
    case 'not_continuable':
      return (
        <>
          <p>Your answer is recorded, but the run does not continue by itself. Continue it with</p>
          <Commands commands={[continuation.resumeCommand]} />
        </>
      );
    case 'other_home':
      return <p className="break-words">Your answer is recorded. {continuation.message}</p>;
  }
}

/**
 * What continues `run` after it was answered in this tab, for a surface that shows the run.
 * Nothing when it goes on by itself, and nothing once it has moved on.
 */
export function AnsweredRunNotice({
  run,
  className,
}: {
  run: Run;
  className: string;
}): ReactElement | null {
  const entry = useAnsweredRuns().find(answered => answered.run.id === run.id);
  if (entry === undefined || !isHeldAtAnswer(run, entry.occurrence)) return null;
  return (
    <div
      role="status"
      data-answered-run={run.id}
      className={`${NOTICE_CLASS} ${className}`}
      // A run card opens its run on click; a click here selects a command.
      onClick={event => event.stopPropagation()}
    >
      <ContinuationText continuation={entry.continuation} />
    </div>
  );
}

/** The same for a page that no longer lists the runs, so each notice names its run. */
export function AnsweredRunList({
  answered,
  showProject,
}: {
  answered: readonly AnsweredRun[];
  showProject: boolean;
}): ReactElement | null {
  if (answered.length === 0) return null;
  return (
    <ul role="status" className="flex shrink-0 flex-col gap-3">
      {answered.map(({ run, continuation }) => (
        <li key={run.id} data-answered-run={run.id} className={NOTICE_CLASS}>
          <div className="mb-1 flex flex-wrap items-center gap-x-3 gap-y-1">
            <span className="text-sm font-medium">{run.workflow}</span>
            <Link
              className="font-mono text-console-11 text-text-tertiary underline"
              to={runDetailPath(run)}
            >
              {shortRunId(run.id)}
            </Link>
            {run.itemKey == null ? null : (
              <span className="font-mono text-sm">{displayItemKey(run.itemKey)}</span>
            )}
            {showProject && run.projectName != null ? (
              <span className="truncate text-console-11 text-text-secondary">
                · {run.projectName}
              </span>
            ) : null}
          </div>
          <ContinuationText continuation={continuation} />
        </li>
      ))}
    </ul>
  );
}
