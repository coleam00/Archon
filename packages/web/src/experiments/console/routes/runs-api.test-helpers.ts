import { listedRun, type ListedRun } from '../primitives/run.test-fixtures';
import { NO_STARTS, type ListedStart, type ListedStarts } from '../primitives/start';

const NO_RUNS = {
  running: 0,
  pending: 0,
  paused: 0,
  failed: 0,
  completed: 0,
  cancelled: 0,
};

const contains = (text: string | null | undefined, search: string): boolean =>
  (text ?? '').toLowerCase().includes(search);

function answer(rows: readonly ListedRun[], query: URLSearchParams): Response {
  const search = query.get('search')?.toLowerCase();
  const codebaseId = query.get('codebaseId');
  const endedAfter = query.get('endedAfter');
  const matching = rows
    .filter(
      run =>
        (codebaseId === null || run.codebase_id === codebaseId) &&
        (search === undefined ||
          [run.workflow_name, run.user_message, run.item_key, run.item_title].some(text =>
            contains(text, search)
          )) &&
        (endedAfter === null ||
          (run.completed_at != null && Date.parse(run.completed_at) >= Date.parse(endedAfter)))
    )
    .sort((a, b) => Date.parse(b.started_at) - Date.parse(a.started_at));
  const counts = { all: matching.length, ...NO_RUNS };
  for (const run of matching) counts[run.status]++;
  const status = query.get('status')?.split(',');
  const listed = matching.filter(run => status === undefined || status.includes(run.status));
  const offset = Number(query.get('offset') ?? 0);
  return Response.json({
    runs: listed.slice(offset, offset + Number(query.get('limit') ?? 50)),
    total: listed.length,
    counts,
  });
}

/** A start as the server lists it, with `over` in place of the neutral values. */
export const listedStart = (over: Partial<ListedStart>): ListedStart => ({
  id: 'start-1',
  receiptId: 'receipt-1',
  bindingId: 'operator-start',
  status: 'pending',
  workflow: 'build',
  project: null,
  itemKey: null,
  refusedAt: null,
  lines: [],
  ...over,
});

/**
 * Answers `GET /api/dashboard/runs` from its query, as the server does, over the runs `rows`
 * returns at that moment, and `GET /api/dashboard/starts` with `starts`. Every other request goes
 * to the fetch installed before. `asked` lists the run queries it answered.
 */
export function serveRuns(
  rows: () => readonly ListedRun[],
  starts: (query: URLSearchParams) => ListedStarts = () => NO_STARTS
): {
  asked: URLSearchParams[];
  restore: () => void;
} {
  const before = globalThis.fetch;
  const asked: URLSearchParams[] = [];
  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const url = new URL(String(input), 'http://localhost');
      if (url.pathname === '/api/dashboard/starts') return Response.json(starts(url.searchParams));
      if (url.pathname !== '/api/dashboard/runs') return before(input, init);
      asked.push(url.searchParams);
      return answer(rows(), url.searchParams);
    },
    { preconnect: before.preconnect }
  );
  return {
    asked,
    restore: () => {
      globalThis.fetch = before;
    },
  };
}

const minutesBefore = (minutes: number): string =>
  new Date(Date.UTC(2026, 10, 1) - minutes * 60_000).toISOString();

/** `count` runs that ended long before any page opened, the newest first. */
export const endedRuns = (
  count: number,
  status: 'completed' | 'failed' = 'completed'
): ListedRun[] =>
  Array.from({ length: count }, (_, n) =>
    listedRun({
      id: `${status}-${String(n)}`,
      workflow_name: 'build',
      codebase_id: 'p1',
      status,
      started_at: minutesBefore(n),
      completed_at: minutesBefore(n),
    })
  );

/** A run that started before every one of `endedRuns`. */
export const olderRun = (
  id: string,
  status: ListedRun['status'],
  fields: Partial<ListedRun> = {}
): ListedRun =>
  listedRun({
    id,
    workflow_name: 'build',
    codebase_id: 'p1',
    status,
    started_at: minutesBefore(100_000),
    ...fields,
  });
