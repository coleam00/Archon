import { composeFanOutScopeSegment } from './fan-out-identity';
import type { ReadNodeRecordEvent } from './node-record-reader';

/** A failed node, with what its record holds when that can be read. */
type NodeFailure = Pick<ReadNodeRecordEvent, 'path'> &
  Partial<Pick<ReadNodeRecordEvent, 'data' | 'metadata'>>;

/** The scope of the composed fan-out an instance's own record belongs to: its path without its identity. */
const instanceScope = (path: string): string => path.slice(0, path.lastIndexOf('__'));

/**
 * The `failures` that no composed fan-out's join took. One inside a composed fan-out counts only
 * when each fan-out around it is among `failures` and failed of its items: a fan-out whose join
 * took the failure completed. A failure whose record does not say where it ran counts.
 */
export function failuresNoJoinTook<T extends NodeFailure>(failures: readonly T[]): T[] {
  // Each fan-out that failed of its items, by its scope, with the scopes around it.
  const failedFanOuts = new Map<string, string[]>();
  for (const { path, data, metadata } of failures) {
    if (metadata?.node.kind !== 'compose_fan_out' || data?.failure_kind !== 'child_failed')
      continue;
    const { node, invocation } = metadata;
    const prefix = path.slice(0, path.length - node.id.length);
    failedFanOuts.set(
      prefix + composeFanOutScopeSegment(node.id, invocation.loopPath),
      (invocation.fanOutPath ?? []).map(frame => frame.scope)
    );
  }
  return failures.filter(({ path, metadata }) => {
    // An instance's record names no fan-out, not even its own.
    const own = metadata?.node.kind === 'compose_fan_out_instance' ? [instanceScope(path)] : [];
    const around = own.flatMap(scope => failedFanOuts.get(scope) ?? []);
    const recorded = (metadata?.invocation.fanOutPath ?? []).map(frame => frame.scope);
    return [...own, ...around, ...recorded].every(scope => failedFanOuts.has(scope));
  });
}
