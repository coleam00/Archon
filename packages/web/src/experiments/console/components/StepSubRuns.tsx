import type { ReactElement } from 'react';
import { Link } from 'react-router';
import { shortRunId } from '../lib/format';
import { statusLabel, statusTextClass, statusTone } from '../lib/run-status';
import { runDetailPath } from '../primitives/run';
import type { SubRun } from '../skills/runs';

/** With more sub-runs than this the list starts closed; its summary still counts them all. */
const OPEN_UP_TO = 10;

/** Sub-runs the run started, each linked to its own page. Every one is listed. */
export function StepSubRuns({
  subRuns,
  projectId,
}: {
  subRuns: readonly SubRun[];
  /** The parent's project, which its sub-runs share. */
  projectId: string | null;
}): ReactElement | null {
  if (subRuns.length === 0) return null;
  const tally = new Map<SubRun['status'], number>();
  for (const { status } of subRuns) tally.set(status, (tally.get(status) ?? 0) + 1);
  const counts = [...tally].map(
    ([status, count]) => `${String(count)} ${statusLabel[status].toLowerCase()}`
  );
  return (
    <details
      className="ml-18 py-1.5 font-mono text-console-12 text-text-secondary"
      open={subRuns.length <= OPEN_UP_TO}
    >
      <summary className="cursor-pointer hover:text-text-primary">
        {`${String(subRuns.length)} sub-run${subRuns.length === 1 ? '' : 's'} (${counts.join(', ')})`}
      </summary>
      <ul className="mt-1 flex flex-col gap-0.5">
        {subRuns.map(({ id, workflow, status, index }) => (
          <li key={id} className="flex flex-wrap items-baseline gap-x-3">
            {index === null ? null : (
              <span className="text-text-tertiary">{`item ${String(index)}`}</span>
            )}
            <span>{workflow}</span>
            <Link
              to={runDetailPath({ id, projectId })}
              title={id}
              className="underline decoration-border-bright underline-offset-2 hover:text-text-primary"
            >
              {shortRunId(id)}
            </Link>
            <span className={statusTextClass[statusTone(status)]}>{statusLabel[status]}</span>
          </li>
        ))}
      </ul>
    </details>
  );
}
