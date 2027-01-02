import type { ReactElement } from 'react';
import { formatDateTime, relativeTime } from '../lib/format';
import { useNow } from '../lib/use-now';
import type { WorkflowListResult } from '../primitives/workflow';

/** Which base branch the offered workflows are read from, and the ones a start cannot run, with why. */
export function WorkflowListNote({
  notStartable,
  definitions,
}: Pick<WorkflowListResult, 'notStartable' | 'definitions'>): ReactElement | null {
  const now = useNow(30_000);
  if (definitions === undefined) return null;
  const { base, remote, fetchedAt, problem } = definitions;
  // A workflow refused for `problem` has it as its message too, so it is said once.
  const reasons = new Map<string, string[]>(problem === undefined ? [] : [[problem, []]]);
  for (const { name, message } of notStartable)
    reasons.set(message, [...(reasons.get(message) ?? []), name]);
  return (
    <div className="mt-1.5 space-y-0.5 text-console-11 text-text-tertiary">
      {base === null ? null : (
        <p>
          Workflows from {base}
          {remote === null ? null : fetchedAt === null ? (
            ', last fetched at an unknown time'
          ) : (
            <>
              , last fetched{' '}
              <time dateTime={fetchedAt} title={formatDateTime(fetchedAt)}>
                {relativeTime(fetchedAt, now)}
              </time>
            </>
          )}
        </p>
      )}
      {[...reasons].map(([message, names]) => (
        <p
          key={message}
          className={message === problem ? 'whitespace-pre-wrap text-error' : 'whitespace-pre-wrap'}
        >
          {names.length === 0 ? null : <span className="font-mono">{names.join(', ')}: </span>}
          {message}
        </p>
      ))}
    </div>
  );
}
