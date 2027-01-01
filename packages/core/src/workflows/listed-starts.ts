/**
 * The open starts with no run, as the console's run list shows them (`GET /api/dashboard/starts`).
 * The store names them (`listStartsWithoutRun`) and the one reader of a start's state
 * (`startMadeBy`, `startStateOf`) says where each stands, as it does for a start read by its id.
 */
import type { StartWithoutRun } from '@archon/workflows/resource-start-store';
import { listedProjectSchema } from '@archon/workflows/run-fields';
import type { WorkflowStoreReader } from '@archon/workflows/store-reader';
import { z } from 'zod';
import { registeredProjects, type ListedProjects } from '../operations/listed-projects';
import type { WorkflowHostRecordsReader } from './host-store';
import { endedStartText, requestedStart, startInWait, startMadeBy } from './start-state';
import type { NamedStart, StartInWait } from './start-state';
import { readWaits } from './waiting-start-read';
import { waitLines } from './waiting-start-text';

export const listedStartSchema = z
  .object({
    /** The id its run will have; null for a start an older binary recorded without one. */
    id: z.string().nullable(),
    /** The receipt and binding that made it; both null for a start no receipt made. */
    receiptId: z.string().nullable(),
    bindingId: z.string().nullable(),
    /** `unreadable`: its record is damaged, so nothing starts it and where it stands is not known. */
    status: z.enum(['pending', 'preparing', 'queued', 'refused', 'unreadable']),
    /** Null when its record does not read. */
    workflow: z.string().nullable(),
    /** Null for a start in no registered project. */
    project: listedProjectSchema.nullable(),
    itemKey: z.string().nullable(),
    /** When it was refused; null for any other. */
    refusedAt: z.string().nullable(),
    /** What it waits for, or why it was refused, in words, one sentence a line. */
    lines: z.array(z.string()),
  })
  .meta({ id: 'ListedStart' });
export type ListedStart = z.infer<typeof listedStartSchema>;

export const listedStartsSchema = z
  .object({
    /** Every start that waits: to be prepared, being prepared, then queued, in queue order. */
    waiting: z.array(listedStartSchema),
    /** One page of the refused starts nothing ended since, the newest first. */
    refused: z.object({ starts: z.array(listedStartSchema), total: z.number() }),
  })
  .meta({ id: 'ListedStarts' });
export type ListedStarts = z.infer<typeof listedStartsSchema>;

export interface ListedStartsQuery {
  codebaseId?: string;
  /** Text to find, as the run list finds it. */
  search?: string;
  /** Only the starts refused at or after this time; the waiting ones are listed whatever it is. */
  refusedAfter?: Date;
  limit: number;
  offset: number;
}

/** `A`-`Z` alone, as the run list's search folds case in SQL. */
const foldAscii = (text: string): string => text.replace(/[A-Z]/g, letter => letter.toLowerCase());

/** Whether `start` holds `search` in a field the run list searches, or its id begins with it. */
function matches(start: StartWithoutRun, projectName: string | undefined, search: string): boolean {
  const sought = foldAscii(search);
  return (
    foldAscii(start.startId ?? '').startsWith(sought) ||
    [start.workflow, start.itemKey, start.message, projectName].some(text =>
      foldAscii(text ?? '').includes(sought)
    )
  );
}

type Standing =
  | { wait: StartInWait<string | null> }
  | Pick<ListedStart, 'status' | 'lines'>
  /** It became a run or ended since the store named it. */
  | null;

function standingOf(named: NamedStart<string | null>): Standing {
  const wait = startInWait(named);
  if (wait !== null) return { wait };
  const { start } = named;
  if (start.status === 'refused') return { status: 'refused', lines: [start.refused.reason] };
  return start.status === 'unreadable'
    ? { status: 'unreadable', lines: [endedStartText(start)] }
    : null;
}

/** Where `start` stands now. A record that does not read is listed as that, and hides no other. */
async function readStanding(
  store: WorkflowStoreReader,
  { origin, startId }: StartWithoutRun
): Promise<Standing> {
  try {
    const named =
      origin !== null
        ? await startMadeBy(store, origin, startId)
        : startId === null
          ? null
          : requestedStart(await store.getResourceStartRequest(startId));
    return named && standingOf(named);
  } catch (error) {
    if (!(error instanceof z.ZodError || error instanceof SyntaxError)) throw error;
    return {
      status: 'unreadable',
      lines: [endedStartText({ status: 'unreadable', error: error.message })],
    };
  }
}

/** The starts `starts` names as the list shows them, each where it stands now. */
async function listed(
  store: WorkflowStoreReader,
  projects: ListedProjects['of'],
  starts: readonly StartWithoutRun[]
): Promise<ListedStart[]> {
  const standings = await Promise.all(starts.map(start => readStanding(store, start)));
  const waits = standings.flatMap(at => (at !== null && 'wait' in at ? [at.wait] : []));
  const waitOf = await readWaits(store, waits);
  return starts.flatMap((start, index) => {
    const at = standings[index] ?? null;
    if (at === null) return [];
    const { origin, startId: id, workflow, itemKey, refusedAt } = start;
    const row = {
      id,
      receiptId: origin?.receiptId ?? null,
      bindingId: origin?.bindingId ?? null,
      workflow,
      project: projects(start.codebaseId),
      itemKey,
      refusedAt,
    };
    if (!('wait' in at)) return [{ ...row, ...at }];
    const read = waitOf(at.wait);
    const status =
      read.kind === 'queued' ? 'queued' : read.start.preparing ? 'preparing' : 'pending';
    return [{ ...row, status, lines: waitLines(read) }];
  });
}

export async function readListedStarts(
  {
    store,
    codebases,
  }: { store: WorkflowStoreReader } & Pick<WorkflowHostRecordsReader, 'codebases'>,
  { codebaseId, search, refusedAfter, limit, offset }: ListedStartsQuery
): Promise<ListedStarts> {
  const projects = await registeredProjects(codebases);
  const open = (await store.listStartsWithoutRun()).filter(
    start =>
      (codebaseId === undefined || start.codebaseId === codebaseId) &&
      (search === undefined || matches(start, projects(start.codebaseId)?.name, search))
  );
  const refused = open.filter(
    ({ refusedAt }) =>
      refusedAt !== null && (refusedAfter === undefined || new Date(refusedAt) >= refusedAfter)
  );
  return {
    waiting: await listed(
      store,
      projects,
      open.filter(({ refusedAt }) => refusedAt === null)
    ),
    refused: {
      starts: await listed(store, projects, refused.slice(offset, offset + limit)),
      total: refused.length,
    },
  };
}
