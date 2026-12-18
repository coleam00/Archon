/**
 * The ref of an attention queue item a run holds. A leaf module so the run-attention
 * projection and the queue both compose refs through the one owner.
 */
const RUN_REF_SEPARATOR = ':';

/**
 * A run id is a UUID. Postgres also takes one without its hyphens, the form an old SQLite
 * default wrote, so both are a run id here.
 */
const RUN_ID = /^[0-9a-f]{8}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{12}$/i;

/**
 * The ref of an item a run holds: its run and, for an item that takes an answer, the
 * occurrence of its pause, so a ref to an earlier pause of the same run no longer matches.
 * A stalled run can hold several items, so each names its stream instead. `runIdOfRef`
 * reads the run back; nothing else builds or parses one.
 */
export function runItemRef(runId: string, part?: string): string {
  return part === undefined ? runId : `${runId}${RUN_REF_SEPARATOR}${part}`;
}

/**
 * The run a run item's ref names, or undefined when the ref is not a run's: an item no run
 * holds (`ask:`, `wait:`, ...) or a malformed ref. Nothing that is not a run id reaches a
 * run lookup, where a store keyed by UUID would fail on it.
 */
export function runIdOfRef(ref: string): string | undefined {
  const runId = ref.split(RUN_REF_SEPARATOR, 1)[0] ?? '';
  return RUN_ID.test(runId) ? runId : undefined;
}
