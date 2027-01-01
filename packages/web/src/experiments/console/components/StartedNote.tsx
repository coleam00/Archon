/**
 * What became of the last start the card sent: the run it is, or, while it has none, what the
 * server says it waits for or how it ended. The live cue reads it again (`K.start`).
 */
import { useEffect, type ReactElement, type ReactNode } from 'react';
import { Link } from 'react-router';
import { shortRunId } from '../lib/format';
import { runDetailPath } from '../primitives/run';
import type { StartedRun } from '../primitives/start';
import * as skill from '../skills';
import { useEntity } from '../store/cache';
import { K } from '../store/keys';
import { ReadFailure } from './ReadFailure';
import { StartLines } from './StartEntry';

/** The start a card sent, with the workflow it is of. */
export type SentStart = StartedRun & { workflow: string };

export function StartedNote({
  sent,
  projectId,
  onBegun,
}: {
  sent: SentStart;
  projectId: string;
  /** Called once the start that waited has a run. */
  onBegun: () => void;
}): ReactElement {
  const { startId, status, workflow } = sent;
  // Only a start an older version recorded has no id to read it by.
  if (startId === null)
    return <Note>Recorded {workflow}. It has not started yet; it waits for its host.</Note>;
  if (status !== 'admitted')
    return <WaitingNote startId={startId} workflow={workflow} onBegun={onBegun} />;
  return (
    <Note>
      Started {workflow} ·{' '}
      <Link
        to={runDetailPath({ id: startId, projectId })}
        className="font-mono underline decoration-border-bright underline-offset-2 hover:text-text-primary"
      >
        {shortRunId(startId)}
      </Link>
    </Note>
  );
}

function WaitingNote({
  startId,
  workflow,
  onBegun,
}: {
  startId: string;
  workflow: string;
  onBegun: () => void;
}): ReactElement {
  const { data, error, refetch } = useEntity(K.start(startId), () => skill.readStart(startId));
  const begun = data?.kind === 'run';
  useEffect(() => {
    if (begun) onBegun();
  }, [begun, onBegun]);
  return (
    <div className="flex flex-col gap-1">
      <Note>
        {data?.kind === 'ended' ? 'Not started' : 'Recorded, not started yet'}: {workflow} ·{' '}
        <span className="font-mono" title={startId}>
          {shortRunId(startId)}
        </span>
      </Note>
      {data !== undefined && data.kind !== 'run' ? (
        <StartLines lines={data.lines} className="px-1" />
      ) : null}
      {error !== undefined ? (
        <ReadFailure retry={refetch}>Could not read the start. {error.message}</ReadFailure>
      ) : null}
    </div>
  );
}

const Note = ({ children }: { children: ReactNode }): ReactElement => (
  <p data-started-run className="px-1 text-console-12 text-text-secondary">
    {children}
  </p>
);
