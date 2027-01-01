import {
  WorkflowSourceIntegrityError,
  resolveContinuationWorkflow,
} from '@archon/workflows/run-source';
import { CapturedWorkflowLoadError, RunFilesRetiredError } from '@archon/workflows/workflow-source';
import { resolveWorkflowName, suggestWorkflowNames } from '@archon/workflows/router';
import {
  findWorkflowLoadError,
  type ResolvedWorkflow,
  type WorkflowSource,
  type WorkflowWithSource,
} from '@archon/workflows/schemas/workflow';
import {
  spellWorkflowCommand,
  type WorkflowDeps,
  type WorkflowCommandSurface,
} from '@archon/workflows/deps';
import type { WorkflowRun } from '@archon/workflows/schemas/workflow-run';
import { discoverWorkflowsWithConfig } from '@archon/workflows/workflow-discovery';

const found = (workflow: ResolvedWorkflow, entries: readonly WorkflowWithSource[]) => ({
  ok: true as const,
  workflow,
  source: entries.find(entry => entry.workflow === workflow)?.source,
});

export async function resolveRunWorkflow(
  deps: Pick<WorkflowDeps, 'loadConfig' | 'providers'>,
  run: WorkflowRun,
  workflowCwd: string,
  surface: WorkflowCommandSurface
): Promise<
  /** `source` is where discovery found the workflow; telemetry alone reads it. */
  | { ok: true; workflow: ResolvedWorkflow; source: WorkflowSource | undefined }
  | {
      ok: false;
      message: string;
      resumeHint?: string;
      sourceError?: WorkflowSourceIntegrityError;
      /** The run's captured workflow is intact and this version refuses it. */
      loadError?: CapturedWorkflowLoadError;
    }
> {
  try {
    const continuation = await resolveContinuationWorkflow(deps, run, workflowCwd);
    if (continuation) return found(continuation.workflow, continuation.workflows);
  } catch (error) {
    if (error instanceof CapturedWorkflowLoadError)
      return { ok: false, message: error.problem, loadError: error };
    // Only a source that is positively gone or unverifiable is a refusal; any other failure
    // is a fault the caller reports as one.
    if (!(error instanceof WorkflowSourceIntegrityError || error instanceof RunFilesRetiredError))
      throw error;
    return {
      ok: false,
      message: `its recorded workflow source is unavailable: ${error.message}`,
      resumeHint: 'Start a fresh run to execute the current workflow.',
      ...(error instanceof WorkflowSourceIntegrityError ? { sourceError: error } : {}),
    };
  }

  // A config or discovery failure is a fault, not a refusal: it propagates to the caller's
  // error boundary rather than reading as an unavailable source. A run that predates source
  // capture continues from live source, as admitted.
  const discovery = await discoverWorkflowsWithConfig(workflowCwd, deps.loadConfig, undefined, {
    admittedRun: true,
  });

  const workflow = resolveWorkflowName(
    run.workflow_name,
    discovery.workflows.map(entry => entry.workflow)
  );
  if (workflow) return found(workflow, discovery.workflows);

  // Discovery reports a filesystem fault as a load error, not a rejection. While any file or
  // directory could not be read, it cannot show the workflow is missing: that is a fault too.
  const readErrors = discovery.errors.filter(error => error.errorType === 'read_error');
  if (readErrors.length > 0) {
    throw new Error(
      `Cannot resolve workflow '${run.workflow_name}' for run ${run.id}: workflow discovery ` +
        `at ${workflowCwd} could not finish reading its workflows.`,
      { cause: readErrors }
    );
  }

  const loadError = findWorkflowLoadError(discovery.errors, run.workflow_name);
  if (loadError) {
    return {
      ok: false,
      message: `Workflow \`${run.workflow_name}\` failed to load: ${loadError.error}\n\nFix the YAML file and try again.`,
    };
  }
  const suggestions = suggestWorkflowNames(
    run.workflow_name,
    discovery.workflows.map(entry => entry.workflow)
  );
  return {
    ok: false,
    message:
      `Workflow \`${run.workflow_name}\` for run ${run.id} was not found.` +
      (suggestions.length
        ? `\n\nDid you mean:\n${suggestions.map(name => `  - ${name}`).join('\n')}`
        : '') +
      '\n\n' +
      `Use ${spellWorkflowCommand(surface, 'list')} to check available workflows.`,
  };
}
