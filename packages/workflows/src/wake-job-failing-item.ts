/**
 * The install's `wake_job_failing` item: the installed wake job keeps failing, or its watcher is
 * gone and none was started in its place. The host decides that (`wakeJobFailure` in core).
 * `no_waker` is another fact: that one says that no waker can pass, and a pass that fails can
 * still have continued some of the work.
 */
import { WAKE_JOB_FAILING_REF } from './attention-item-refs';
import type { AttentionQueueItem } from './attention-queue-item';
import { archonCommand, WAKE_SCHEDULE_STATUS_ARGS } from './wake-schedule-commands';

export type WakeJobFailingQueueItem = Extract<AttentionQueueItem, { kind: 'wake_job_failing' }>;

/** The one item of `failure`, for `AttentionQueueSource.itemsWithoutRun`; none without one. */
export function wakeJobFailingItems(
  failure: Pick<WakeJobFailingQueueItem, 'state' | 'since' | 'cause'> | undefined
): WakeJobFailingQueueItem[] {
  if (failure === undefined) return [];
  return [
    {
      kind: 'wake_job_failing',
      ref: WAKE_JOB_FAILING_REF,
      project: null,
      priority: false,
      revision: 1,
      labels: {},
      pausedAt: failure.since,
      ...failure,
      showWith: archonCommand(WAKE_SCHEDULE_STATUS_ARGS),
    },
  ];
}

/** Since when and why it fails, and the command that shows more. */
export function wakeJobFailingLines(item: WakeJobFailingQueueItem): string[] {
  const { state, since, cause, showWith } = item;
  return [
    state === 'failing'
      ? `no pass of the wake job has succeeded since ${since}: ${cause ?? 'no reason recorded'}`
      : `the wake job's watcher was last seen at ${since}, and the scheduler has started none since`,
    `paused work may not continue. See what is wrong: ${showWith}`,
  ];
}
