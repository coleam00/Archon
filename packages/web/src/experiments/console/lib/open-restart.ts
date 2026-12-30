import type { Run } from '../primitives/run';

type OpenRestart = NonNullable<Run['openRestart']>;

/**
 * The open restart that does a failed run's work in its place, so the console does not resume the
 * run beside it. Only a failed run has one: a run resumed from the CLI beside its restart can be
 * paused at a provider limit while that restart is open, and it keeps its Resume.
 */
export function restartReplacing(
  run: Pick<Run, 'status' | 'openRestart'>
): OpenRestart | undefined {
  return run.status === 'failed' ? run.openRestart : undefined;
}

/** What the console calls a restart: its id, or its receipt when an older version recorded none. */
export function restartName(open: OpenRestart): string {
  return open.runId ?? open.startId ?? `receipt ${open.receiptId}`;
}
