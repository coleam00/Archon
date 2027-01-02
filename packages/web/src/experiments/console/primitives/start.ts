import type { components } from '@/lib/api.generated';

/** A start with no run, as `GET /api/dashboard/starts` lists it: one that waits, or was refused. */
export type ListedStart = components['schemas']['ListedStart'];

/** The starts a runs tab shows: every one that waits, and a page of the refused ones. */
export type ListedStarts = components['schemas']['ListedStarts'];
export const NO_STARTS: ListedStarts = { waiting: [], refused: { starts: [], total: 0 } };

/** What `runStart` answers a start with: its id, which its run has too, and where it stood then. */
export type StartedRun = Pick<components['schemas']['RunStartResult'], 'startId' | 'status'>;

/** Where a start stands by its id: it is a run, it waits, or it ended without one. */
export type StartRead = { kind: 'run' } | { kind: 'waits' | 'ended'; lines: readonly string[] };
