/**
 * What a run waiting to start waits for, with a link to the run that holds it: what the start
 * recorded on its run (`recordedStartWait`), else what its item read says (`runStartWait`). The
 * read comes from the project's items, the one read the board uses, so a run page needs no item
 * key. Nothing when neither says, or while the run is set up: its label says that already.
 */
import type { ReactElement } from 'react';
import { Link } from 'react-router';
import { knownStartWait, recordedStartWait, runStartWait, type StartWait } from '../lib/start-wait';
import { isBeingSetUp } from '../lib/run-status';
import { runDetailPath, type Run } from '../primitives/run';
import { useBoardItems } from '../factory/useBoardItems';

export function StartWaitNote({
  run,
  className = '',
}: {
  run: Pick<Run, 'id' | 'projectId' | 'waitingToStart' | 'startWait' | 'awaitingExecution'>;
  className?: string;
}): ReactElement | null {
  const { projectId, startWait } = run;
  if (run.waitingToStart !== true || isBeingSetUp(run) || projectId === null) return null;
  // A kind a newer binary recorded that this console cannot word falls back to the item read.
  if (startWait != null && knownStartWait(startWait.kind))
    return (
      <WaitText wait={recordedStartWait(startWait)} projectId={projectId} className={className} />
    );
  return <ItemWait runId={run.id} projectId={projectId} className={className} />;
}

function ItemWait({
  runId,
  projectId,
  className,
}: {
  runId: string;
  projectId: string;
  className: string;
}): ReactElement | null {
  const { data } = useBoardItems(projectId);
  const read = data?.find(item => item.runs.some(run => run.id === runId));
  const wait = read === undefined ? null : runStartWait(read, runId);
  return wait === null ? null : (
    <WaitText wait={wait} projectId={projectId} className={className} />
  );
}

function WaitText({
  wait,
  projectId,
  className,
}: {
  wait: StartWait;
  projectId: string;
  className: string;
}): ReactElement {
  return (
    <span data-start-wait className={`text-console-12 text-text-secondary ${className}`}>
      {wait.text}
      {wait.holderRunId === undefined ? null : (
        <>
          {' · '}
          <Link
            to={runDetailPath({ id: wait.holderRunId, projectId })}
            onClick={event => event.stopPropagation()}
            className="relative underline decoration-border-bright underline-offset-2 hover:text-text-primary"
          >
            open that run
          </Link>
        </>
      )}
    </span>
  );
}
