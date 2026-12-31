import type { ReactElement } from 'react';
import { Link } from 'react-router';
import { runDetailPath } from '../primitives/run';
import { shortRunId } from '../lib/format';
import { useQuietSubRuns } from '../lib/use-quiet-sub-runs';

/**
 * A run blocked on its sub-runs. It takes no answer of its own: each sub-run is its own
 * attention item, and this run continues by itself when they finish. Each sub-run is linked to
 * its own page, which says what it needs and how to answer it; this block says neither, so it
 * never disagrees with that page. While the process of one is quiet on another machine nobody
 * can say that this run continues, so it does not.
 */
export function SubRunsBlock({
  childRunIds,
  projectId,
}: {
  childRunIds: readonly string[];
  projectId: string | null;
}): ReactElement {
  const quietSubRuns = useQuietSubRuns();
  const quiet = childRunIds.filter(id => quietSubRuns.has(id));
  return (
    <span data-sub-runs className="flex flex-col gap-0.5 text-text-secondary">
      <span>
        {quiet.length === 0
          ? 'This run continues by itself when its sub-runs finish.'
          : `This run may wait until someone acts: ${quiet.map(id => `sub-run ${shortRunId(id)}`).join(', ')} ran on another machine and was not seen for a while.`}{' '}
        Each sub-run's page says what it needs.
      </span>
      <span className="flex flex-wrap gap-x-2">
        {childRunIds.map(id => (
          <Link
            key={id}
            data-sub-run={id}
            to={runDetailPath({ id, projectId })}
            onClick={event => event.stopPropagation()}
            className="font-mono underline decoration-border-bright underline-offset-2 hover:text-text-primary"
          >
            sub-run {shortRunId(id)}
          </Link>
        ))}
      </span>
    </span>
  );
}
