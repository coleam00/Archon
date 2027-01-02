/**
 * The waits for a provider's limit in a window, over or not (the `runListLimitWaits`
 * operation, `archon workflow limit-waits`). The event log holds both ends of a wait: its
 * `wait_started` row, and the row that took the run out of the pause, each written in the
 * transaction that changed the run. This module owns how they pair.
 */
import { z } from 'zod';
import { listedProjectSchema, type ListedProject } from './run-fields';
import { TERMINAL_RUN_EVENT_TYPES } from './schemas/run-status';
import { waitLimitRecordSchema } from './schemas/wait-limit';
import type { WorkflowEventRow } from './schemas/workflow-event';
import { workflowItemSchema } from './schemas/workflow-run';
import type { IWorkflowStore } from './store';
import type { WorkflowEventType } from './store/event-types';

/** The rows that end a pause: the run goes on, or it ends. */
const WAIT_END_EVENT_TYPES: readonly WorkflowEventType[] = [
  'workflow_unpaused',
  ...TERMINAL_RUN_EVENT_TYPES,
];

const limitWaitSchema = z
  .object({
    run: z.object({ id: z.string(), workflow: z.string() }),
    project: listedProjectSchema
      .nullable()
      .describe("The run's project; null for a run in no registered one"),
    item: workflowItemSchema
      .pick({ key: true })
      .extend({ title: z.string().nullable() })
      .nullable()
      .describe("The item the run belongs to, its root run's item for a sub-run; null for none"),
    startedAt: z
      .string()
      .datetime()
      .describe('When the wait began, also when that is before the window'),
    endedAt: z
      .string()
      .datetime()
      .nullable()
      .describe('When the run went on or ended; null while the wait still lasts'),
    waitedMs: z
      .number()
      .int()
      .describe('The part of the wait inside the window; a wait that still lasts counts to until'),
    provider: z
      .string()
      .nullable()
      .describe(
        'The provider whose limit it was; null when not recorded, as for every wait from before Archon recorded it'
      ),
    limitClass: waitLimitRecordSchema.shape.limit_class
      .nullable()
      .describe(
        'quota_exhausted: a used-up quota. rate_limited: a rate limit that outlasted the retries. Null when not recorded, as provider is'
      ),
  })
  .meta({ id: 'LimitWait' });
export type LimitWait = z.infer<typeof limitWaitSchema>;

export const limitWaitListSchema = z.object({
  since: z.string().datetime(),
  until: z.string().datetime().describe('The end of the window: when the list was read'),
  waits: z.array(limitWaitSchema).describe('The waits that overlap the window, newest first'),
  total: z.number().int().describe('How many waits match, also past limit'),
  totalWaitedMs: z
    .number()
    .int()
    .describe(
      'The sum of waitedMs over every match, also past limit. Runs that waited side by side add up, so it can exceed the window'
    ),
});
export type LimitWaitList = z.infer<typeof limitWaitListSchema>;

/**
 * One run's provider-limit waits, from its rows in stored order. Order pairs them, not time:
 * rows of older binaries have whole seconds. A wait with no end row still lasts.
 */
function foldLimitWaits(
  rows: readonly WorkflowEventRow[]
): Pick<LimitWait, 'startedAt' | 'endedAt' | 'provider' | 'limitClass'>[] {
  const waits: ReturnType<typeof foldLimitWaits> = [];
  for (const row of rows) {
    const last = waits.at(-1);
    if (row.event_type === 'wait_started' && row.data.kind === 'quota') {
      const limit = waitLimitRecordSchema.safeParse(row.data).data;
      waits.push({
        startedAt: row.created_at,
        endedAt: null,
        provider: limit?.provider ?? null,
        limitClass: limit?.limit_class ?? null,
      });
    } else if (last?.endedAt === null && WAIT_END_EVENT_TYPES.some(t => t === row.event_type)) {
      last.endedAt = row.created_at;
    }
  }
  return waits;
}

/** The provider-limit waits that overlap a window, each in the project `projectOf` its codebase. */
export async function readLimitWaits(
  store: Pick<
    IWorkflowStore,
    'listWaitStarts' | 'listEventsForRuns' | 'getWorkflowRunItemIds' | 'getItem'
  >,
  query: { since: Date; until: Date; codebaseId?: string; limit: number },
  projectOf: (codebaseId: string | null) => ListedProject | null
): Promise<LimitWaitList> {
  const { since, until, codebaseId, limit } = query;
  const starts = await store.listWaitStarts({
    kind: 'quota',
    ...(codebaseId === undefined ? {} : { codebaseId }),
  });
  const runs = new Map(starts.map(start => [start.runId, start]));
  const events = await store.listEventsForRuns(
    [...runs.keys()],
    ['wait_started', ...WAIT_END_EVENT_TYPES]
  );
  const matches = [...runs.values()]
    .flatMap(run =>
      foldLimitWaits(events.get(run.runId) ?? []).map(wait => {
        const startedAt = Date.parse(wait.startedAt);
        const endedAt = wait.endedAt === null ? Number.POSITIVE_INFINITY : Date.parse(wait.endedAt);
        return {
          run,
          wait,
          startedAt,
          overlaps: startedAt < until.getTime() && endedAt > since.getTime(),
          waitedMs: Math.min(endedAt, until.getTime()) - Math.max(startedAt, since.getTime()),
        };
      })
    )
    .filter(match => match.overlaps)
    .sort((a, b) => b.startedAt - a.startedAt || (a.run.runId < b.run.runId ? -1 : 1));
  const listed = matches.slice(0, limit);
  const items = new Map<string, LimitWait['item']>();
  for (const runId of new Set(listed.map(({ run }) => run.runId))) {
    const [itemId] = await store.getWorkflowRunItemIds([runId]);
    const item = itemId === undefined ? null : await store.getItem(itemId);
    items.set(runId, item && { key: item.key, title: item.title ?? null });
  }
  return {
    since: since.toISOString(),
    until: until.toISOString(),
    waits: listed.map(({ run, wait, waitedMs }) => ({
      run: { id: run.runId, workflow: run.workflowName },
      project: projectOf(run.codebaseId),
      item: items.get(run.runId) ?? null,
      ...wait,
      waitedMs,
    })),
    total: matches.length,
    totalWaitedMs: matches.reduce((sum, match) => sum + match.waitedMs, 0),
  };
}
