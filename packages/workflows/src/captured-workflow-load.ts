/**
 * Whether this version still loads the workflow a stopped run captured, asked before anyone tries
 * to continue the run. `resolveContinuationWorkflow` refuses such a run when it is continued; what
 * a run needs (attention, its page, an answer) has to say so first.
 */
import { createLogger } from '@archon/paths';
import { BUNDLED_IS_BINARY, BUNDLED_VERSION } from '@archon/paths/bundled-build';
import {
  CONTINUATION_REFUSED_METADATA_KEY,
  continuationRefusal,
} from './schemas/continuation-refusal';
import { readWorkflowSourceState, type WorkflowSourceMetadata } from './schemas/run-metadata';
import { runStopRequest } from './schemas/run-stop-request';
import type { WorkflowRun } from './schemas/workflow-run';
import type { WorkflowLoadResult } from './schemas/workflow';
import {
  assertCapturedWorkflowLoads,
  CapturedWorkflowLoadError,
} from './workflow-source/integrity';

// Modules under `./workflow-source` and `./workflow-discovery` are imported where they are used: both
// reach back to the readers of this module.

type CaptureDiscovery = Pick<WorkflowLoadResult, 'errors'> & { names: ReadonlySet<string> };

/**
 * One discovery per capture and process: neither a capture nor the code of a process changes, and
 * runs that started from the same files share one capture. Null when the version that took the
 * capture is the one running, which loaded its workflows at the start.
 */
const discoveries = new Map<string, Promise<CaptureDiscovery | null>>();

async function discoverCapture({ root, digest }: WorkflowSourceMetadata) {
  const { capturedSourceRoots, readManifest } = await import('./workflow-source');
  const manifest = await readManifest(root);
  // Every source checkout has the same version, so only a release's tells anything.
  if (BUNDLED_IS_BINARY && manifest.engine_version === BUNDLED_VERSION) return null;
  const { discoverWorkflowsWithConfig } = await import('./workflow-discovery');
  const roots = capturedSourceRoots({ root, digest, config: manifest.source_config });
  const noLiveConfig = () => Promise.reject(new Error('A captured source has its own settings'));
  const { workflows, errors } = await discoverWorkflowsWithConfig(root, noLiveConfig, roots, {
    admittedRun: true,
  });
  return { names: new Set(workflows.map(({ workflow }) => workflow.name)), errors };
}

/**
 * Why `run` can never continue: its captured workflow no longer loads. Undefined when it loads, and
 * when that cannot be told (no capture, one that does not read, or another home's), which the
 * resume reports.
 */
export async function capturedWorkflowLoadError(
  run: Pick<WorkflowRun, 'id' | 'workflow_name' | 'metadata'>
): Promise<CapturedWorkflowLoadError | undefined> {
  const source = readWorkflowSourceState(run.metadata);
  if (source.kind !== 'recorded') return undefined;
  const { isOtherHomesSource } = await import('./workflow-source/whereabouts');
  if (isOtherHomesSource(source.record)) return undefined;
  const key = source.record.store_key ?? source.record.root;
  try {
    const discovery = discoveries.get(key) ?? discoverCapture(source.record);
    discoveries.set(key, discovery);
    const found = await discovery;
    if (found === null || found.names.has(run.workflow_name)) return undefined;
    // Incomplete discovery does not prove anything about the workflow.
    if (found.errors.some(({ errorType }) => errorType === 'read_error')) return undefined;
    assertCapturedWorkflowLoads(run, found.errors);
    return undefined;
  } catch (error) {
    if (error instanceof CapturedWorkflowLoadError) return error;
    discoveries.delete(key);
    createLogger('workflow.captured_load').warn(
      { err: error as Error, runId: run.id },
      'workflow.captured_workflow_unread'
    );
    return undefined;
  }
}

/**
 * `run` as its row reads once a continuation of it was refused (`continuationRefusal`), when it is
 * paused and its captured workflow no longer loads: every reader of a paused row then says what a
 * refused wake pass would have recorded. Any other run is returned as it is. Nothing is stored.
 */
export async function withLoadRefusal<Run extends WorkflowRun>(run: Run): Promise<Run> {
  if (run.status !== 'paused' || runStopRequest(run) !== undefined) return run;
  const error = await capturedWorkflowLoadError(run);
  if (error === undefined) return run;
  const refusal = { kind: 'workflow_not_loadable', message: error.message } as const;
  return {
    ...run,
    metadata: {
      ...run.metadata,
      [CONTINUATION_REFUSED_METADATA_KEY]: continuationRefusal(run.metadata, refusal),
    },
  };
}
