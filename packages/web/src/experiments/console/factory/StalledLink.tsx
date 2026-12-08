/**
 * The mark a board card and a Table row carry beside the item's state when a run of it is stalled.
 * It links to that run's page, where its stalled turns can be ended.
 */
import type { ReactElement } from 'react';
import { Link } from 'react-router';
import { STALLED_LABEL } from '../lib/run-status';
import { runDetailPath } from '../primitives/run';
import { CHIP } from '../routes/board/standing';
import { INNER } from './BoardCardProgress';

export function StalledLink({
  projectId,
  runId,
}: {
  projectId: string;
  runId: string;
}): ReactElement {
  return (
    <Link
      data-stalled-link={runId}
      to={runDetailPath({ id: runId, projectId })}
      className={`${INNER} inline-flex shrink-0 cursor-pointer items-center whitespace-nowrap rounded-md px-2 py-1 text-console-12 font-semibold ${CHIP.needs_you.tone} hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-bright`}
    >
      {STALLED_LABEL} · open its run
    </Link>
  );
}
