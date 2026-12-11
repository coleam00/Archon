/**
 * The ref of an attention queue item a run holds. A leaf module so the run-attention
 * projection and the queue both compose refs through the one owner.
 */
const RUN_REF_SEPARATOR = ':';

/**
 * The ref of an item a run holds: its run and, for an item that takes an answer, the
 * occurrence of its pause, so a ref to an earlier pause of the same run no longer matches.
 * A stalled run can hold several items, so each names its stream instead. `runIdOfRef`
 * reads the run back; nothing else builds or parses one.
 */
export function runItemRef(runId: string, part?: string): string {
  return part === undefined ? runId : `${runId}${RUN_REF_SEPARATOR}${part}`;
}

export function runIdOfRef(ref: string): string {
  return ref.split(RUN_REF_SEPARATOR, 1)[0] ?? '';
}
