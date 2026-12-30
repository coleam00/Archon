/**
 * The install's `overdue_clock` item: the clock times that passed without a start, and what helps.
 * The host decides which those are (`overdueClockRules` in core).
 */
import { OVERDUE_CLOCK_REF } from './attention-item-refs';
import type { AttentionQueueItem } from './attention-queue-item';
import { wakerCommandsText } from './no-waker-item';
import { WAKE_SCHEDULE_INSTALL_COMMAND } from './wake-schedule-commands';

export type OverdueClockQueueItem = Extract<AttentionQueueItem, { kind: 'overdue_clock' }>;

/** The one item of `rules`, for `AttentionQueueSource.itemsWithoutRun`; none when there are none. */
export async function overdueClockItems(
  rules: OverdueClockQueueItem['rules'],
  /** Read only when a time is overdue. */
  host: { watched(): Promise<boolean>; startWith(): Promise<string[]> }
): Promise<OverdueClockQueueItem[]> {
  if (rules.length === 0) return [];
  const due = rules.map(({ scheduledFor }) => Date.parse(scheduledFor));
  return [
    {
      kind: 'overdue_clock',
      ref: OVERDUE_CLOCK_REF,
      project: null,
      priority: false,
      revision: 1,
      labels: {},
      pausedAt: new Date(Math.min(...due)).toISOString(),
      rules,
      watched: await host.watched(),
      startWith: await host.startWith(),
    },
  ];
}

/** Each time that did not start, then what starts it: a watcher, or why the one that runs did not. */
export function overdueClockLines({ rules, watched, startWith }: OverdueClockQueueItem): string[] {
  return [
    ...rules.map(
      ({ bindingId, scheduledFor, timeZone }) =>
        `${bindingId}: ${scheduledFor.slice(11, 16)} (${timeZone}) on ${scheduledFor.slice(0, 10)} has not started`
    ),
    ...(watched
      ? [
          'a process that watches events runs, and has not started it. See what is wrong: archon trigger check',
          'if that names no problem, restart a watcher that runs an older Archon',
          `archon serve starts only the times of rules on the hosts it drains; the wake job starts every rule: ${WAKE_SCHEDULE_INSTALL_COMMAND}`,
        ]
      : [`nothing that starts clock times runs. Start it: ${wakerCommandsText(startWith)}`]),
  ];
}
