/**
 * How a rebuild reads a waiting start's recorded cause (`rebuildStart` in `waiting-start.ts`),
 * and a hand-off retry the run's end (`retry-handoff.ts`), as of now: the store, the project a
 * launch path is in, and the workflow a run ran (`workflowOfRun`, which a run's graph reads too).
 */
import { CLI_WORKFLOW_SURFACE, type WorkflowDeps } from '@archon/workflows/deps';
import type { IWorkflowStore } from '@archon/workflows/store';
import type { ResolvedWorkflow } from '@archon/workflows/schemas/workflow';
import type { WorkflowRun } from '@archon/workflows/schemas/workflow-run';
import { registeredProjectKeyForPath } from '../services/codebase-checkout-resolver';
import { declaredInputNames, undeclaredInputReads } from './declared-inputs';
import type { WorkflowHost, WorkflowHostRecordsReader } from './host-store';
import { launchProjectKey } from './run-ended';
import type { RunEndedBinding } from './trigger-files';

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
  /** The workflow an ended run ran, which alone knows the inputs it declares. */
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
 * (`resolveRunWorkflow`). A rebuilt start and a hand-off retry read an ended run's declarations
 * through this, as its completion read them; a run's graph draws its nodes, live or ended.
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
 * The reads `inputs` makes of inputs the ended `run`'s workflow does not declare, joined as the
 * completion refuses them (`missing`), or why that workflow cannot be read. Undefined when there
 * are none, and without reading the workflow when the binding reads none of the run's inputs.
 */
export async function undeclaredEndedReads(
  inputs: RunEndedBinding['runEnded']['inputs'],
  run: WorkflowRun,
  reads: Pick<RebuildReads, 'endedWorkflow'>
): Promise<{ missing: string } | { refused: string } | undefined> {
  if (!Object.values(inputs ?? {}).some(source => 'input' in source)) return undefined;
  const ended = await reads.endedWorkflow(run);
  if ('refused' in ended) return ended;
  const problems = undeclaredInputReads(
    inputs,
    run.workflow_name,
    declaredInputNames(ended.workflow)
  );
  return problems.length === 0 ? undefined : { missing: problems.join('; ') };
}
