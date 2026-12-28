import type { ReactElement } from 'react';
import { Link } from 'react-router';
import type { KeptResult } from '../lib/action-results';
import { shortRunId } from '../lib/format';
import { displayItemKey } from '../lib/item-key';
import { runDetailPath } from '../primitives/run';
import { ActionFeedback } from './RunActionButtons';

/**
 * What was done on cards that have since closed (`useKeptResults`), for the page that holds it.
 * `className` places it: sticky in a list, because the card may have been far down.
 */
export function ClosedCardResults({
  results,
  showProject,
  onDismiss,
  className,
}: {
  results: readonly KeptResult[];
  showProject: boolean;
  onDismiss: (cardKey: string) => void;
  className: string;
}): ReactElement | null {
  if (results.length === 0) return null;
  return (
    <ul
      className={`z-10 flex max-h-[40%] shrink-0 flex-col gap-2 overflow-y-auto rounded border border-border-bright bg-surface-elevated px-4 py-3 ${className}`}
    >
      {results.map(({ card, run, result }) => (
        <li
          key={card.key}
          data-action-result={card.key}
          className="flex flex-wrap items-center gap-x-3 gap-y-1"
        >
          <span className="text-sm font-medium text-text-primary">{run.workflow}</span>
          <Link
            className="font-mono text-console-11 text-text-tertiary underline"
            to={runDetailPath({ id: run.id, projectId: null })}
          >
            {shortRunId(run.id)}
          </Link>
          {card.item === undefined ? null : (
            <span className="font-mono text-sm text-text-primary">
              {displayItemKey(card.item.key)}
            </span>
          )}
          {showProject && card.projectName !== null ? (
            <span className="truncate text-console-11 text-text-secondary">
              · {card.projectName}
            </span>
          ) : null}
          <ActionFeedback {...result} />
          <button
            type="button"
            onClick={() => {
              onDismiss(card.key);
            }}
            className="ml-auto rounded border border-border px-2 py-0.5 text-console-11 text-text-tertiary hover:border-border-bright hover:bg-surface-hover hover:text-text-primary"
          >
            Dismiss
          </button>
        </li>
      ))}
    </ul>
  );
}
