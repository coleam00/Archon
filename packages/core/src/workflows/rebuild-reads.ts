/**
 * How a rebuild reads a waiting start's recorded cause (`rebuildStart` in `waiting-start.ts`),
 * and a hand-off retry the run's end or asks (`retry-handoff.ts`), as of now: the store, the
 * project a launch path is in, and the workflow a run ran (`workflowOfRun`, which a run's graph
 * and a close of its asks read too).
 */
import { CLI_WORKFLOW_SURFACE, type WorkflowDeps } from '@archon/workflows/deps';
import type { IWorkflowStore } from '@archon/workflows/store';
import type { ResolvedWorkflow } from '@archon/workflows/schemas/workflow';
import type { WorkflowRun } from '@archon/workflows/schemas/workflow-run';
import { readSubrunMetadata } from '@archon/workflows/schemas/run-metadata';
import { declaredInputNames } from '@archon/workflows/workflow-inputs';
import { registeredProjectKeyForPath } from '../services/codebase-checkout-resolver';
import type { RunInputs } from './declared-inputs';
import type { WorkflowHost, WorkflowHostRecordsReader } from './host-store';
import { launchProjectKey } from './run-ended';

export interface RebuildReads {
  store: Pick<
    IWorkflowStore,
    | 'getWorkflowRun'
    | 'getItem'
    | 'getItemRuns'
    | 'listItemAsks'
    | 'listItemLinks'
    | 'listItemRulings'
    | 'listEventsForRuns'
    | 'listWorkflowEvents'
  >;
  projectKeyOf: (cwd: string) => Promise<string | null>;
  /** The workflow a past run ran, which alone knows the inputs it declares. */
  endedWorkflow: (
    run: WorkflowRun
  ) => Promise<{ workflow: ResolvedWorkflow } | { refused: string }>;
  now: Date;
}

/** How a rebuild on `host` reads a start's recorded cause, as of now. */
export function rebuildReads(host: Pick<WorkflowHost, 'deps' | 'records'>): RebuildReads {
  return {
    store: host.deps.store,
    projectKeyOf: launchProjectKey(cwd => registeredProjectKeyForPath(cwd, host.records.codebases)),
    endedWorkflow: run => workflowOfRun(host, run),
    now: new Date(),
  };
}

/**
 * The workflow a run runs or ran, resolved from its project's checkout as a resume would
 * (`resolveRunWorkflow`). A rebuilt start, a hand-off retry and a close of a run's asks read that
 * run's declarations through this; a run's graph draws its nodes, live or ended.
 */
export async function workflowOfRun(
  host: {
    deps: Pick<WorkflowDeps, 'loadConfig' | 'providers'>;
    records: { codebases: Pick<WorkflowHostRecordsReader['codebases'], 'getCodebase'> };
  },
  run: WorkflowRun
): Promise<{ workflow: ResolvedWorkflow } | { refused: string }> {
  const codebase = run.codebase_id
    ? await host.records.codebases.getCodebase(run.codebase_id)
    : null;
  if (!codebase) return { refused: `run ${run.id} is in no registered project` };
  // Loaded here, as `definition-source.ts` loads discovery: a command that reads no definition
  // reaches this module through `run-ended.ts` and must not load discovery with it.
  const { resolveRunWorkflow } = await import('./resolve-run-workflow');
  const resolved = await resolveRunWorkflow(
    host.deps,
    run,
    codebase.default_cwd,
    CLI_WORKFLOW_SURFACE
  );
  return resolved.ok ? { workflow: resolved.workflow } : { refused: resolved.message };
}

/**
 * A past run's inputs with the names its workflow declares, as the write that ended it read
 * them. This reads the run's definition, so a caller asks only for a binding that reads one of
 * its inputs (`readsRunInput`).
 */
export async function recordedRunInputs(
  run: WorkflowRun,
  reads: Pick<RebuildReads, 'endedWorkflow'>
): Promise<RunInputs> {
  const ended = await reads.endedWorkflow(run);
  if ('refused' in ended) return { unreadable: ended.refused };
  return {
    run,
    declaredInputs: declaredInputNames(ended.workflow),
    // The run's `$INPUTS`, as `resolveRunInputs` reads them.
    inputs: readSubrunMetadata(run.metadata).inputs ?? {},
  };
}
