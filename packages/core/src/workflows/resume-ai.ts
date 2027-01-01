import { createLogger } from '@archon/paths';
import type { WorkflowDeps } from '@archon/workflows/deps';
import { NoDefaultProviderError, UnknownProviderError } from '@archon/provider-contract';
import {
  assertRunCredentials,
  prepareRunAiConfiguration,
  type PreparedRunAiConfiguration,
} from '@archon/workflows/run-preflight';
import { RunPreflightRefusedError } from '@archon/workflows/run-preflight-refusal';
import type { ResolvedWorkflow } from '@archon/workflows/schemas/workflow';
import { isContainerRun, type WorkflowRun } from '@archon/workflows/schemas/workflow-run';
import { runProjectConfigRoot } from '@archon/workflows/workflow-source';

const log = createLogger('resume-ai');

/**
 * A resume refused a run because its AI configuration or login cannot be used now. Nothing was
 * written. It names no resume or abandon command: each surface offers those beside it.
 */
export class ResumeAiNotReadyError extends Error {
  constructor(run: Pick<WorkflowRun, 'id' | 'status'>, cause: unknown) {
    super(
      `Run ${run.id} was not resumed: its AI configuration or login cannot be used. It stays ${run.status}. ` +
        (cause instanceof Error ? cause.message : String(cause)),
      { cause }
    );
    this.name = 'ResumeAiNotReadyError';
  }
}

/**
 * Whether `error` refused a resume for a login or configuration that only an operator can
 * repair. Any other cause, such as a busy database, can pass by itself.
 */
export function needsAiRepair(error: unknown): boolean {
  if (!(error instanceof ResumeAiNotReadyError)) return false;
  const { cause } = error;
  return (
    cause instanceof RunPreflightRefusedError ||
    cause instanceof UnknownProviderError ||
    cause instanceof NoDefaultProviderError
  );
}

/**
 * Refuse a resume of `run` before it is admitted when the AI configuration it recorded cannot be
 * restored or a login it needs is missing. A check that could not decide does not refuse. A
 * container has its own native logins, so for a container run only the stored ones are checked
 * here; the caller checks the rest with the returned configuration once the container is back.
 *
 * The executor prepares and checks again once the run is admitted (`layerRunCredentials`),
 * because a login can expire in between. Every error refuses, whatever its type: a wake pass
 * only logs one that is thrown, and the run would then wait with no reason an operator can read.
 */
export async function assertResumeAiReady(
  deps: WorkflowDeps,
  workflow: ResolvedWorkflow,
  run: WorkflowRun,
  { cwd, codebaseId }: { cwd: string; codebaseId: string | undefined }
): Promise<PreparedRunAiConfiguration> {
  try {
    const prepared = await prepareRunAiConfiguration(deps, workflow, cwd, {
      configRoot: runProjectConfigRoot(run.metadata, cwd),
      codebaseId,
      continuationRun: run,
    });
    await assertRunCredentials(deps, prepared, isContainerRun(run) ? 'pending-container' : { cwd });
    return prepared;
  } catch (error) {
    log.warn({ err: error, runId: run.id }, 'workflow_resume_ai_not_ready');
    throw new ResumeAiNotReadyError(run, error);
  }
}
