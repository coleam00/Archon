/**
 * The processes the agents of ended runs left running: which they are, and the listing
 * attention reads.
 *
 * A process inherits the id of the run it was started in (`WORKFLOW_ID`). That names the run
 * well enough to show an operator, and not well enough to end anything: a screen server an
 * agent was first to start passes the id on to every window a person opens later. So nothing
 * here signals a process; `workflow end-processes` does, for one run an operator names.
 *
 * A search reads the whole process table, so it runs when a run ends and in a waker's pass, and
 * leaves its answer in `ARCHON_HOME/leftover-processes.json`. The attention list and the host's
 * attention observer (`attention-observer.ts`), which wakes waiters when the answer changes, read
 * that file, check only the processes it lists, and leave out those of a run that ended less than
 * {@link LEFTOVER_STAYS_MS} ago. The file holds every leftover from the run's end.
 *
 * Not covered: Windows, container runs, a program whose environment macOS hides, and a run
 * whose record was deleted.
 */
import { tellOperator } from '@archon/paths/operator-warning';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import { createLogger, getArchonHome } from '@archon/paths';
import {
  collectCredentialValues,
  redactAuthoredText,
  redactCredentialText,
} from '@archon/paths/credential-redaction';
import { isMissingPathError } from '@archon/paths/missing-path';
import { currentProcessOwner } from '@archon/paths/process-owner';
import {
  isSameProcess,
  processTableSupported,
  readOwnProcesses,
  type ProcessEntry,
} from '@archon/paths/process-table';
import { replaceFileAsync } from '@archon/paths/replace-file';
import { readLiveServerRecords } from '@archon/paths/server-discovery';
import { readStartExecutor } from '@archon/workflows/schemas/run-metadata';
import {
  isContainerRun,
  isTerminalRunStatus,
  readExecutionOwner,
  type WorkflowRun,
} from '@archon/workflows/schemas/workflow-run';
import { splitAttentionRead } from '@archon/workflows/schemas/attention-degraded';
import type { LeftoverProcessRead } from '@archon/workflows/processes-left-item';
import type { IWorkflowStore } from '@archon/workflows/store';
import { readWakeLastPass } from '../workflows/wake-last-pass';

const log = createLogger('leftover-processes');

export type LeftoverStore = Pick<IWorkflowStore, 'getWorkflowRunsByIds' | 'listUnfinishedRuns'>;

/** How old the last search is before a waker's pass makes another. */
const SEARCH_INTERVAL_MS = 60_000;
const COMMAND_MAX_LENGTH = 500;
/**
 * How long after its run ended a process must still run before attention names it. Much of what
 * runs on ends by itself, such as the housekeeping git starts after a fetch or a commit, which was
 * seen gone within two minutes; five leave room for a larger repository. What stays runs for
 * hours, so naming it five minutes later loses little.
 */
export const LEFTOVER_STAYS_MS = 5 * 60_000;

const listedProcessSchema = z.object({
  runId: z.string(),
  pid: z.number().int().positive(),
  /** `ProcessIdentity.start`. */
  start: z.string(),
  startedAt: z.string(),
  /** Its arguments on one line, credentials masked. */
  command: z.string(),
  cwd: z.string().nullable(),
});
export type ListedProcess = z.infer<typeof listedProcessSchema>;

// Older and newer binaries read the same file: a key one does not know is dropped, not refused.
const listingSchema = z.object({
  /** The host the processes run on. */
  host: z.string(),
  /** When the last search started, whether or not it succeeded. */
  searchedAt: z.string(),
  /** What the last search that succeeded found. */
  processes: z.array(listedProcessSchema),
  /** Why searches fail, and since when; absent once one succeeds. */
  failure: z.object({ at: z.string(), reason: z.string() }).optional(),
});
type Listing = z.infer<typeof listingSchema>;

export function leftoverProcessesPath(archonHome = getArchonHome()): string {
  return join(archonHome, 'leftover-processes.json');
}

/** The stored listing; undefined when nothing was searched here. Throws when it does not read. */
async function readListing(): Promise<Listing | undefined> {
  const path = leftoverProcessesPath();
  try {
    const listing = listingSchema.parse(JSON.parse(await readFile(path, 'utf8')));
    // Another host's processes cannot be checked from here.
    return listing.host === currentProcessOwner.host ? listing : undefined;
  } catch (error) {
    if (isMissingPathError(error)) return undefined;
    const reason = error instanceof z.ZodError ? z.prettifyError(error) : (error as Error).message;
    throw new Error(`${path} does not read: ${reason}`, { cause: error });
  }
}

/** The processes listed for `runId`, still running or not. Throws when the listing does not read. */
export async function listedProcessesOf(runId: string): Promise<ListedProcess[]> {
  return ((await readListing())?.processes ?? []).filter(listed => listed.runId === runId);
}

/** A process the agents of ended run `runId` left. */
export interface LeftoverProcess {
  runId: string;
  process: ProcessEntry;
}

/**
 * The processes of `entries` that an ended run left: each carries the id of a run in `runs`
 * that has ended and ran in no container, and is neither a process Archon has a record of
 * (`recorded`, by PID) nor one that got the id from such a process. Archon hands no id to a
 * process it starts detached (`detachedChildEnv` in the CLI). A server, a wake pass or a
 * `start execute` that an agent runs in its own shell does carry the id of the agent's run, and
 * so does all it starts before a node sets another. So does an executor that an older Archon
 * started before an update. The way up stops at a parent with another id, since what a server
 * started for an ended run is not the server's own.
 */
export function findLeftovers(
  entries: readonly ProcessEntry[],
  runs: readonly WorkflowRun[],
  recorded: ReadonlySet<number>
): LeftoverProcess[] {
  const ended = new Set(
    runs.filter(run => isTerminalRunStatus(run.status) && !isContainerRun(run)).map(run => run.id)
  );
  const byPid = new Map(entries.map(entry => [entry.pid, entry]));
  const isArchons = (entry: ProcessEntry): boolean => {
    if (recorded.has(entry.pid)) return true;
    const parent = byPid.get(entry.parentPid);
    return parent?.env.WORKFLOW_ID === entry.env.WORKFLOW_ID && isArchons(parent);
  };
  return entries.flatMap(entry => {
    const runId = entry.env.WORKFLOW_ID;
    return runId !== undefined && ended.has(runId) && !isArchons(entry)
      ? [{ runId, process: entry }]
      : [];
  });
}

/**
 * The PIDs Archon has a record of its own for: this process, the executor of each unfinished
 * run, the wake job's watcher and this home's servers. A run's executor is read from its row and
 * not from the owner's endpoint, which an owner that sleeps through a wait gives up. Compared by
 * PID alone: a reused one can hide a leftover, never list a live owner.
 */
async function recordedPids(store: LeftoverStore): Promise<Set<number>> {
  const { values: unfinished, degraded } = splitAttentionRead(await store.listUnfinishedRuns());
  if (degraded.length > 0)
    throw new Error(
      `the owner of run ${degraded.map(({ runId }) => runId).join(', ')} is unknown, because its record does not read`
    );
  const wake = await readWakeLastPass();
  if (wake.kind === 'unreadable')
    throw new Error(`the wake job's record does not read: ${wake.reason}`);
  return new Set([
    process.pid,
    ...unfinished.flatMap(({ metadata }) => {
      const executor = readStartExecutor(metadata);
      return [
        readExecutionOwner(metadata)?.pid ?? [],
        executor?.kind === 'handed_off' ? executor.pid : [],
      ].flat();
    }),
    ...(wake.kind === 'read' ? [wake.pass.pid] : []),
    ...readLiveServerRecords().map(({ pid }) => pid),
  ]);
}

/** Read the process table now and return what ended runs left. Throws when it cannot tell. */
export async function currentLeftovers(
  store: LeftoverStore,
  readProcesses = readOwnProcesses
): Promise<LeftoverProcess[]> {
  const entries = readProcesses();
  // A test or another install may put anything here, and a store reads an id as its own kind.
  const ids = new Set(entries.flatMap(({ env }) => z.guid().safeParse(env.WORKFLOW_ID).data ?? []));
  if (ids.size === 0) return [];
  const runs = await store.getWorkflowRunsByIds([...ids]);
  // Read after the table, so the owner of a run that started meanwhile is known.
  return findLeftovers(entries, runs, await recordedPids(store));
}

/** A leftover as it is stored and shown. */
function listed({ runId, process: { pid, start, startedAt, ...entry } }: LeftoverProcess) {
  const known = redactCredentialText(entry.args.join(' '), {
    values: collectCredentialValues(entry.env),
  });
  const command = redactAuthoredText(known).slice(0, COMMAND_MAX_LENGTH);
  return { runId, pid, start, startedAt, command, cwd: entry.cwd };
}

async function search(store: LeftoverStore, readProcesses?: () => ProcessEntry[]): Promise<void> {
  const searchedAt = new Date().toISOString();
  const host = currentProcessOwner.host;
  try {
    const found = await currentLeftovers(store, readProcesses).then(
      leftovers => ({ processes: leftovers.map(listed) }),
      (error: unknown) => ({ reason: (error as Error).message })
    );
    if ('reason' in found) {
      log.warn({ reason: found.reason }, 'leftover_processes.search_failed');
      tellOperator(`Leftover processes could not be looked up: ${found.reason}`);
    }
    // A listing that does not read is replaced: this search knows more than it says.
    const earlier = await readListing().catch(() => undefined);
    // Another process searched after this one began.
    if (earlier !== undefined && earlier.searchedAt > searchedAt) return;
    const listing: Listing =
      'reason' in found
        ? {
            host,
            searchedAt,
            processes: earlier?.processes ?? [],
            failure: { at: earlier?.failure?.at ?? searchedAt, reason: found.reason },
          }
        : { host, searchedAt, ...found };
    await replaceFileAsync(leftoverProcessesPath(), `${JSON.stringify(listing)}\n`, {
      permissions: 'owner-only',
    });
  } catch (err) {
    log.warn({ err }, 'leftover_processes.listing_not_written');
    tellOperator(`The list of leftover processes could not be saved: ${(err as Error).message}`);
  }
}

let running: Promise<void> | undefined;
let next: Promise<void> | undefined;

/**
 * Search for what ended runs left and store it. Never throws: a search that fails is logged and
 * stored as the listing's `failure`. Calls made while a search runs share the one after it, so
 * they see what was true when they asked, and a large fan-out does not search once per child.
 */
export function searchLeftovers(
  store: LeftoverStore,
  readProcesses?: () => ProcessEntry[]
): Promise<void> {
  if (!processTableSupported) return Promise.resolve();
  if (next !== undefined) return next;
  if (running !== undefined) {
    next = running.then(() => {
      next = undefined;
      return searchLeftovers(store, readProcesses);
    });
    return next;
  }
  running = search(store, readProcesses).finally(() => {
    running = undefined;
  });
  return running;
}

/** A waker's search: none while the last one, by any process, is under a minute old. */
export async function searchLeftoversIfDue(store: LeftoverStore): Promise<void> {
  const last = (await readListing().catch(() => undefined))?.searchedAt;
  if (last !== undefined && Date.now() - Date.parse(last) < SEARCH_INTERVAL_MS) return;
  await searchLeftovers(store);
}

/** What attention shows, with the identity of each process. */
export interface StoredLeftovers extends LeftoverProcessRead {
  left: readonly { run: WorkflowRun; processes: readonly ListedProcess[] }[];
}

/**
 * What attention shows: the listed processes that still run {@link LEFTOVER_STAYS_MS} after their
 * run ended, by that run, and why the listing may be out of date, which waits for nothing. Never
 * searches, and never throws. A failure is returned and not logged: attention shows it, and the
 * host's attention observer reads this every two seconds.
 */
export async function readLeftovers(
  store: LeftoverStore,
  now = new Date()
): Promise<StoredLeftovers> {
  if (!processTableSupported) return { left: [] };
  try {
    const listing = await readListing();
    if (listing === undefined) return { left: [] };
    const alive = listing.processes.filter(isSameProcess);
    const runIds = new Set(alive.map(({ runId }) => runId));
    const runs = runIds.size === 0 ? [] : await store.getWorkflowRunsByIds([...runIds]);
    // With no known end, waiting could hide a process for good.
    const stayed = ({ completed_at: end }: WorkflowRun): boolean =>
      end === null || now.getTime() - end.getTime() >= LEFTOVER_STAYS_MS;
    return {
      // A failed run that was resumed runs again: what it left is its own until it ends.
      left: runs
        .filter(run => isTerminalRunStatus(run.status) && stayed(run))
        .map(run => ({ run, processes: alive.filter(({ runId }) => runId === run.id) })),
      failure: listing.failure,
    };
  } catch (error) {
    return { left: [], failure: { at: null, reason: (error as Error).message } };
  }
}
