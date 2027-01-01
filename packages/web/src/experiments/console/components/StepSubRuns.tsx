import type { ReactElement } from 'react';
import { Link } from 'react-router';
import { shortRunId } from '../lib/format';
import {
  statusLabel,
  statusTextClass,
  WAITING_TO_START_LABEL,
  type RunStatus,
} from '../lib/run-status';
import { runDetailPath } from '../primitives/run';
import type { SubRun } from '../skills/runs';

/** With more sub-runs than this the list starts closed; its summary still counts them all. */
const OPEN_UP_TO = 10;

/** A sub-run's status in the words and colours the console uses for a run. */
function shown(status: SubRun['status']): { label: string; tone: RunStatus } {
  return status === 'pending'
    ? { label: WAITING_TO_START_LABEL, tone: 'paused' }
    : { label: statusLabel[status], tone: status };
}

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
  const tally = new Map<string, number>();
  for (const { status } of subRuns) {
    const { label } = shown(status);
    tally.set(label, (tally.get(label) ?? 0) + 1);
  }
  const counts = [...tally].map(([label, count]) => `${String(count)} ${label.toLowerCase()}`);
  return (
    <details
      className="ml-18 py-1.5 font-mono text-console-12 text-text-secondary"
      open={subRuns.length <= OPEN_UP_TO}
    >
      <summary className="cursor-pointer hover:text-text-primary">
        {`${String(subRuns.length)} sub-run${subRuns.length === 1 ? '' : 's'} (${counts.join(', ')})`}
      </summary>
      <ul className="mt-1 flex flex-col gap-0.5">
        {subRuns.map(({ id, workflow, status, index }) => {
          const { label, tone } = shown(status);
          return (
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
              <span className={statusTextClass[tone]}>{label}</span>
            </li>
          );
        })}
      </ul>
    </details>
  );
}
