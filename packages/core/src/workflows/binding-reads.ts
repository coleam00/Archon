/** Which bindings an observation pass read for, and what failed for each. */
import type { LoadedSource } from './event-set';
import type { SourceReads } from './named-reads';

/** Why something a source read could not be used, and the bindings it was read for. */
export interface ObserveFailure {
  bindingIds: readonly string[];
  error: string;
}

/** The bindings of `source` that wake this wait. */
export function bindingsWaking(
  { descriptions }: Pick<LoadedSource, 'descriptions'>,
  wait: { workflowName: string; event: string }
): string[] {
  return descriptions.flatMap(({ bindingId, wake }) =>
    wake?.workflow === wait.workflowName && wake.wait === wait.event ? [bindingId] : []
  );
}

/** The bindings `reads` were made for, each with its own failure, or the whole read's. */
export function readBindings(
  source: LoadedSource,
  { waits, labels, openedIssues }: SourceReads,
  failures: readonly ObserveFailure[],
  error: string | undefined
): { bindingId: string; error?: string }[] {
  const ids = new Set([
    ...[...labels, ...openedIssues].map(({ bindingId }) => bindingId),
    ...waits.flatMap(wait => bindingsWaking(source, wait)),
  ]);
  return [...ids].map(bindingId => {
    const own = failures.filter(failure => failure.bindingIds.includes(bindingId));
    const failed = failures.length > 0 ? own.map(failure => failure.error).join('; ') : error;
    return { bindingId, ...(failed ? { error: failed } : {}) };
  });
}
