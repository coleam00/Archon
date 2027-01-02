/**
 * The read of one run, or of the start that waits under its id: the one read behind `runGet` on
 * every surface and the text of `archon workflow get`. It gathers what the run's document says
 * (`@archon/workflows/run-document`) and decides what a failed read costs: the row, its events and
 * its project must read, and any other fact is left undefined, which the document names in `unread`.
 */
import { tellOperator } from '@archon/paths/operator-warning';
import { createLogger } from '@archon/paths';
import { readCapacityWaitNow } from '@archon/workflows/capacity-wait';
import { observeRunOwners } from '@archon/workflows/owner-observation';
import { readFailedResume } from '@archon/workflows/failed-run-resume';
import { readFailedRunWayOn } from '@archon/workflows/failed-run-way-on';
import type { RunRead } from '@archon/workflows/run-document';
import type { ListedProject } from '@archon/workflows/run-fields';
import type { ListedRunRow } from '@archon/workflows/run-list';
import { attentionItemsOf, type RunNeeds } from '@archon/workflows/run-needs';
import { readRunUsageReport } from '@archon/workflows/run-usage-read';
import { isAttentionDegraded } from '@archon/workflows/schemas/attention-degraded';
import { PROVIDER_EVENT_ROW_TYPES } from '@archon/workflows/store';
import type { WorkflowStoreReader } from '@archon/workflows/store-reader';
import { getTerminalRecord } from '@archon/workflows/terminal-record';
import { runThroughput } from '@archon/workflows/throughput';
import { readListedProject } from '../operations/listed-projects';
import { observeRunOwner } from '../services/run-attention-watch';
import type { WorkflowHostRecordsReader } from './host-store';
import {
  readContinuingRuns,
  readNeedsOf,
  readRequestingRun,
  readRunBranch,
  readRunStopFacts,
  readSubRuns,
  runCheckoutPath,
} from './run-facts';
import { type NamedRun, readNamedRun } from './start-state';
import { readWaitingStart, type WaitingStartRead } from './waiting-start-read';

export interface RunReadDeps {
  store: WorkflowStoreReader;
  isolation: WorkflowHostRecordsReader['isolation'];
  codebases: WorkflowHostRecordsReader['codebases'];
}

/** What a full id names, read whole. `needs` is what the run's text words, beside its items. */
export type NamedRunRead =
  | { kind: 'run'; read: RunRead; needs: RunNeeds }
  | { kind: 'start'; start: WaitingStartRead<string>; project: ListedProject | null }
  | Extract<NamedRun, { kind: 'missing' }>;

/** Reads what an id names. A surface holds one over its stores. */
export interface RunReader {
  read(id: string, options?: { throughput?: boolean }): Promise<NamedRunRead>;
}

/** The run is there, and its history does not read. `text` is the same for a person. */
export class RunHistoryError extends Error {
  constructor(
    message: string,
    readonly text: string,
    options?: ErrorOptions
  ) {
    super(message, options);
    this.name = 'RunHistoryError';
  }
}

const messageOf = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

const log = (): ReturnType<typeof createLogger> => createLogger('workflow.run-read');

/** A fact the run is shown without when it does not read; the failure is logged. */
async function optionalFact<T>(
  runId: string,
  fact: string,
  read: () => Promise<T>
): Promise<T | undefined> {
  try {
    return await read();
  } catch (error) {
    log().warn({ err: error as Error, runId, fact }, 'workflow.run_fact_unread');
    tellOperator(
      `Could not read '${fact.replaceAll('_', ' ')}' of run ${runId}: ${(error as Error).message}`
    );
    return undefined;
  }
}

async function readHistory(
  store: WorkflowStoreReader,
  run: ListedRunRow,
  throughput: boolean
): Promise<Pick<RunRead, 'events' | 'terminalRecord' | 'throughput'>> {
  let history: Pick<RunRead, 'events' | 'terminalRecord'>;
  try {
    // A long run has thousands of provider events, and nothing here reads them.
    const events = await store.listWorkflowEvents(run.id, {
      excludeEventTypes: PROVIDER_EVENT_ROW_TYPES,
    });
    history = { events, terminalRecord: getTerminalRecord(run.status, events) };
  } catch (error) {
    log().warn({ err: error as Error, runId: run.id }, 'workflow.run_events_unread');
    throw new RunHistoryError(
      `Workflow run events unavailable: ${messageOf(error)}`,
      `Workflow run events unavailable: ${run.id}: ${messageOf(error)}`,
      { cause: error }
    );
  }
  if (!throughput) return history;
  try {
    return { ...history, throughput: runThroughput(run.id, history.events) };
  } catch (error) {
    const message = `Cannot compute throughput for run ${run.id}: ${messageOf(error)}`;
    throw new RunHistoryError(message, message, { cause: error });
  }
}

/** The run `id` names as the run list reads its row, so that both show the same fields. */
async function readNamed(
  store: WorkflowStoreReader,
  id: string
): Promise<Exclude<NamedRun, { kind: 'run' }> | { kind: 'run'; run: ListedRunRow }> {
  try {
    const named = await readNamedRun(store, id);
    if (named.kind !== 'run') return named;
    const [listed] = await store.listRuns({ ids: [named.run.id] });
    if (listed === undefined) return { kind: 'missing' };
    if (isAttentionDegraded(listed.run)) throw new Error(`run ${named.run.id} could not be read`);
    return { kind: 'run', run: listed.run };
  } catch (error) {
    log().error({ err: error as Error, runId: id }, 'workflow.run_read_failed');
    throw new Error(`Failed to get workflow run: ${messageOf(error)}`, { cause: error });
  }
}

export function runReader({ store, isolation, codebases }: RunReadDeps): RunReader {
  return {
    async read(id, { throughput = false } = {}) {
      const named = await readNamed(store, id);
      if (named.kind === 'missing') return named;
      if (named.kind !== 'run')
        return {
          kind: 'start',
          start: await readWaitingStart(store, named),
          project: await readListedProject(codebases, named.codebaseId),
        };
      const { run } = named;
      const history = await readHistory(store, run, throughput);
      const [owner = null] = await observeRunOwners(
        { observe: row => observeRunOwner(store, row) },
        [run]
      );
      const needs = await readNeedsOf(store, isolation, run, owner);
      const read: RunRead = {
        run,
        ...history,
        owner,
        usage: await readRunUsageReport(store, run),
        project: await readListedProject(codebases, run.codebase_id),
        attentionItems: attentionItemsOf(needs),
        capacityWait: await readCapacityWaitNow(store, run),
        wayOn: await optionalFact(run.id, 'way_on', async () =>
          run.status === 'failed'
            ? readFailedRunWayOn(store, run, await readFailedResume(store, run, history.events))
            : null
        ),
        stopFacts: await optionalFact(run.id, 'stop_facts', () => readRunStopFacts(store, run)),
        requestedBy: await optionalFact(run.id, 'requested_by', () =>
          readRequestingRun(store, run)
        ),
        continuedBy: await optionalFact(run.id, 'continued_by', () =>
          readContinuingRuns(store, run)
        ),
        subRuns: await optionalFact(run.id, 'sub_runs', () => readSubRuns(store, run)),
        checkout: {
          ...runCheckoutPath(run),
          branch: await optionalFact(run.id, 'branch', () => readRunBranch(isolation, run)),
        },
      };
      return { kind: 'run', read, needs };
    },
  };
}
