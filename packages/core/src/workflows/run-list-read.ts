/**
 * The read of one page of runs: the one read behind `runList` on every surface and
 * `archon workflow status`. It owns the page, its `total` and `counts`, the place `next` names, and
 * which runs could not be read. Each run is a `RunSummary` (`@archon/workflows/run-summary`),
 * newest start first.
 */
import { observeRunOwners } from '@archon/workflows/owner-observation';
import { listedProjectSchema } from '@archon/workflows/run-fields';
import {
  isAfterPosition,
  RunListCursorError,
  type ListedRunRead,
  type ListedRunRow,
  type RunListQuery,
  type RunPosition,
} from '@archon/workflows/run-list';
import { runSummary, runSummarySchema, type RunSummary } from '@archon/workflows/run-summary';
import {
  attentionDegradedSchema,
  splitAttentionRead,
} from '@archon/workflows/schemas/attention-degraded';
import type { WorkflowRunStatus } from '@archon/workflows/schemas/workflow-run';
import { runCountsSchema, type RunCounts } from '@archon/workflows/schemas/workflow-run-listing';
import type { IWorkflowStore } from '@archon/workflows/store';
import { z } from 'zod';
import type { ListedProjects } from '../operations/listed-projects';
import { openRuns, type OpenRunStore } from '../operations/open-work';
import { observeRunOwner } from '../services/run-attention-watch';

export type RunListReadStore = OpenRunStore &
  Pick<IWorkflowStore, 'listRuns' | 'countRuns' | 'getWorkflowRun' | 'findChildRuns'>;

export const runListSchema = z.object({
  /** The project listed; null for the whole install. */
  project: listedProjectSchema.nullable(),
  /** The page, newest start first. */
  runs: z.array(runSummarySchema),
  /** How many runs match past the page, those that could not be read included. */
  total: z.number().int(),
  /** Every run of the listed project or install by status, whatever `status` or `open` asked. */
  counts: runCountsSchema,
  /** Pass as `after` for the following page; null at the end. */
  next: z.string().nullable(),
  /** The runs of this page that could not be read. */
  degraded: z.array(attentionDegradedSchema),
});
export type RunList = z.infer<typeof runListSchema>;

/** The `open` runs after a place, and how many there are in all. */
async function readOpenPage(
  store: OpenRunStore & Pick<IWorkflowStore, 'listRuns'>,
  scope: { codebaseId?: string },
  { after, limit }: { after?: RunPosition; limit: number }
): Promise<{ total: number; page: ListedRunRead[] }> {
  let total = 0;
  const ids: string[] = [];
  // To the end, past the page: an item's end decides whether each candidate counts.
  for await (const position of openRuns(store, scope)) {
    total++;
    if (ids.length < limit && (after === undefined || isAfterPosition(position, after)))
      ids.push(position.id);
  }
  return { total, page: await store.listRuns({ ids }) };
}

const totalOf = (counts: RunCounts, statuses: readonly WorkflowRunStatus[] | undefined): number =>
  statuses === undefined
    ? counts.all
    : [...new Set(statuses)].reduce((sum, status) => sum + counts[status], 0);

/** A place as `next` carries it. It names a run everyone may list, so it is not signed. */
const positionSchema = z.strictObject({ startedAt: z.string(), id: z.string() });
const encodePosition = (position: RunPosition): string =>
  Buffer.from(JSON.stringify(position)).toString('base64url');
function decodePosition(text: string): RunPosition {
  try {
    return positionSchema.parse(JSON.parse(Buffer.from(text, 'base64url').toString('utf8')));
  } catch (cause) {
    throw new RunListCursorError({ cause });
  }
}

/** A listed run, and the row it was read from: what a caller adds to the run comes from that row. */
export interface ListedRun {
  summary: RunSummary;
  row: ListedRunRow;
}

/**
 * One page of the runs of `projects`' scope. `entries` are the runs of `list`, in its order.
 * Throws `RunListCursorError` when `after` is not a `next` this read gave.
 */
export async function readRunList(
  store: RunListReadStore,
  projects: ListedProjects,
  query: {
    statuses?: readonly WorkflowRunStatus[];
    open?: boolean;
    after?: string;
    limit: number;
  }
): Promise<{ list: RunList; entries: ListedRun[] }> {
  const { statuses, open, after, limit } = query;
  const scope = projects.scope === null ? {} : { codebaseId: projects.scope.id };
  // One more than asked says whether a page follows.
  const asked: Extract<RunListQuery, { limit: number }> = {
    ...scope,
    ...(after === undefined ? {} : { after: decodePosition(after) }),
    limit: limit + 1,
  };
  const [counts, read]: [RunCounts, { total?: number; page: ListedRunRead[] }] = await Promise.all([
    store.countRuns(scope),
    open === true
      ? readOpenPage(store, scope, asked)
      : store.listRuns({ ...asked, statuses }).then(page => ({ page })),
  ]);
  const page = read.page.slice(0, limit);
  const last = page.at(-1);
  const { values, degraded } = splitAttentionRead(page.map(({ run }) => run));
  const owners = await observeRunOwners({ observe: run => observeRunOwner(store, run) }, values);
  const entries = values.map((row, index) => ({
    row,
    summary: runSummary(row, {
      project: projects.of(row.codebase_id),
      owner: owners[index] ?? null,
    }),
  }));
  return {
    list: {
      project: projects.scope,
      runs: entries.map(({ summary }) => summary),
      total: read.total ?? totalOf(counts, statuses),
      counts,
      next: last !== undefined && read.page.length > limit ? encodePosition(last.position) : null,
      degraded,
    },
    entries,
  };
}
