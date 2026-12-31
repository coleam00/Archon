import { composeFanOutScopeSegment } from './fan-out-identity';
import type { ReadNodeRecordEvent } from './node-record-reader';

/** A failed node, with what its record holds when that can be read. */
type NodeFailure = Pick<ReadNodeRecordEvent, 'path'> &
  Partial<Pick<ReadNodeRecordEvent, 'data' | 'metadata'>>;

/**
 * The `failures` that no composed fan-out's join took. One inside a composed fan-out counts only
 * when each fan-out around it is among `failures` and failed of its items: a fan-out whose join
 * took the failure completed. A failure whose record does not say where it ran counts.
 */
export function failuresNoJoinTook<T extends NodeFailure>(failures: readonly T[]): T[] {
  // The scope of each fan-out that failed of its items.
  const failedFanOuts = new Set<string>();
  for (const { path, data, metadata } of failures) {
    if (metadata?.node.kind !== 'compose_fan_out' || data?.failure_kind !== 'child_failed')
      continue;
    const { node, invocation } = metadata;
    const prefix = path.slice(0, path.length - node.id.length);
    failedFanOuts.add(prefix + composeFanOutScopeSegment(node.id, invocation.loopPath));
  }
  return failures.filter(({ metadata }) =>
    (metadata?.invocation.fanOutPath ?? []).every(({ scope }) => failedFanOuts.has(scope))
  );
}
