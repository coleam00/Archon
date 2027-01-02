import type { Run } from '../primitives/run';

/** What does a failed run's work again, or waits to, as the server decided it. */
export type RunRepair = NonNullable<Run['repair']>;

/** What the console calls an open start: its id, or its receipt when an older version recorded none. */
export function openStartName(
  open: Pick<NonNullable<Run['openRestart']>, 'runId' | 'startId' | 'receiptId'>
): string {
  return open.runId ?? open.startId ?? `receipt ${open.receiptId}`;
}

/** Whether the restart that repairs run `runId` is its own, or one of a later run of the failure. */
export function whoseRestart(
  runId: string,
  { of }: Extract<RunRepair, { by: 'restart' }>
): 'Its restart' | 'A later restart' {
  return of === runId ? 'Its restart' : 'A later restart';
}
