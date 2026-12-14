import type { ReactElement } from 'react';
import { Link } from 'react-router';
import { runDetailPath } from '../primitives/run';
import { shortRunId } from '../lib/format';

/**
 * A run blocked on its sub-runs. It takes no answer of its own: each sub-run is its own
 * attention item, and this run continues by itself when they finish. Each sub-run is linked to
 * its own page, which says what it needs and how to answer it; this block says neither, so it
 * never disagrees with that page.
 */
export function SubRunsBlock({
  childRunIds,
  projectId,
}: {
  childRunIds: readonly string[];
  projectId: string | null;
}): ReactElement {
  return (
    <span data-sub-runs className="flex flex-col gap-0.5 text-text-secondary">
      <span>
        This run continues by itself when its sub-runs finish. Each sub-run's page says what it
        needs.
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
