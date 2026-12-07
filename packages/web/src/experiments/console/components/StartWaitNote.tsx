/**
 * What a run waiting to start waits for, with a link to the run that holds it, as its item read
 * says (`runStartWait`). The read comes from the project's items, the one read the board uses,
 * so a run page needs no item key. Nothing for a run that is not waiting, is on no item, or whose
 * item read says nothing: its label already reads "Waiting to start".
 */
import type { ReactElement } from 'react';
import { Link } from 'react-router';
import { runStartWait } from '../lib/start-wait';
import type { Run } from '../primitives/run';
import { runPath } from '../routes/board/standing';
import { useBoardItems } from '../factory/useBoardItems';

export function StartWaitNote({
  run,
  className = '',
}: {
  run: Pick<Run, 'id' | 'projectId' | 'waitingToStart'>;
  className?: string;
}): ReactElement | null {
  const { projectId } = run;
  if (run.waitingToStart !== true || projectId === null) return null;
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
  if (wait === null) return null;
  return (
    <span data-start-wait className={`text-console-12 text-text-secondary ${className}`}>
      {wait.text}
      {wait.holderRunId === undefined ? null : (
        <>
          {' · '}
          <Link
            to={runPath(projectId, wait.holderRunId)}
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
