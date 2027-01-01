import { ISOLATION_ENV_ID_METADATA_KEY } from '@archon/workflows/schemas/run-metadata';
import { canonicalPath } from '@archon/paths/canonical-path';
import { InvalidCodebaseDefaultCwdError } from '@archon/core/utils/codebase-path';
import type { WorkflowHost } from '@archon/core/workflows/host-store';
import type { Codebase } from '@archon/core/schemas/codebase';
import {
  classifyIsolationError,
  resolveFolderBackend,
  type ContainerBackend,
  type ExecutionContext,
  type PreparedEnv,
} from '@archon/isolation';
import type { OverlayMode } from '@archon/workflows/container-context';
import type { WorkflowRun } from '@archon/workflows/schemas/workflow-run';
import { resolveCodebaseForPath } from '@archon/core/services/codebase-checkout-resolver';
import {
  folderCodebase,
  resolveContainerBackendConfig,
} from '@archon/core/workflows/run-container';
import { assertInheritedWorkflowCodebase, getLog } from './workflow-shared';

/**
 * The project a resumed run belongs to: the one its row records, else the project of its
 * working path. A resume registers nothing, so a run outside any registered project is
 * refused.
 */
export async function resolveResumeCodebase(
  host: WorkflowHost,
  cwd: string,
  codebaseId: string | undefined
): Promise<Codebase> {
  let codebase: Codebase | null;
  try {
    codebase = codebaseId
      ? await host.records.codebases.getCodebase(codebaseId)
      : (await resolveCodebaseForPath(await canonicalPath(cwd), host.records.codebases)).codebase;
  } catch (error) {
    if (error instanceof InvalidCodebaseDefaultCwdError) throw error;
    const err = error as Error;
    getLog().warn({ err, cwd }, 'cli.codebase_lookup_failed');
    throw new Error(`Cannot resume workflow: project lookup failed.\nError: ${err.message}`, {
      cause: err,
    });
  }
  if (codebaseId && !codebase) throw new Error(`Project "${codebaseId}" no longer exists.`);
  if (!codebase) {
    throw new Error(
      'Cannot resume: this directory belongs to no registered project.\n' +
        'Run the resume from the checkout of the project the run belongs to.'
    );
  }
  await assertInheritedWorkflowCodebase(host, codebase.id);
  return codebase;
}

/** The folder-backend seam's result: where the run executes, and its container. */
export interface FolderExecution {
  workingCwd: string;
  execContext: ExecutionContext;
  /** Handed to the engine, which tears the container down when the run ends. */
  container: {
    backend: ContainerBackend;
    envId: string | undefined;
    overlayMode: OverlayMode | undefined;
  };
}

/**
 * Prepare a resumed container run's execution: restart its container over the overlay it kept,
 * through the folder-backend seam.
 */
export async function prepareFolderExecution(input: {
  host: WorkflowHost;
  codebase: Codebase;
  resumable: WorkflowRun;
}): Promise<FolderExecution> {
  const { host, codebase, resumable } = input;
  // Do NOT swallow loadConfig errors: the container policy (its image) comes from this
  // config. loadConfig returns defaults when no config file exists (not an error).
  const folderConfig = await host.deps.loadConfig(codebase.default_cwd);
  const containerConfig = resolveContainerBackendConfig(folderConfig?.container);
  const backend = resolveFolderBackend(folderCodebase(codebase), {
    container: true,
    store: host.records.isolation,
    containerConfig,
  });
  const prepared = await resumeFolderContainer(backend, resumable, containerConfig.image);
  // The container mounts the overlay at the SAME absolute path (same-absolute-
  // path invariant), so prepared.cwd is the folder root. Consume it explicitly
  // rather than assuming the run's working path: the container backend returns a
  // container-side cwd.
  return {
    workingCwd: prepared.cwd,
    execContext: prepared.execContext,
    container: { backend, envId: prepared.envId, overlayMode: prepared.overlayMode },
  };
}

/**
 * Rediscover + restart the container for this run: `docker start` a
 * suspended container, or recreate one over the persisted upper volume
 * (the accumulated overlay is preserved). The env id was stamped into the
 * run metadata at first-run creation. resumeEnv fails LOUD if the volume
 * is gone (un-applied work lost) rather than restarting from empty.
 *
 * Resume admission precedes this restart, including on a
 * write-back-only resume where no DAG node will re-execute — kept uniform
 * with the mid-DAG-approval resume, which DOES need a live container. The
 * subsequent write-back apply runs in an INDEPENDENT `docker run` helper
 * over the volume (see overlay.ts), so it neither needs nor races the
 * restarted run container.
 */
async function resumeFolderContainer(
  backend: ContainerBackend,
  resumable: WorkflowRun,
  image: string
): Promise<PreparedEnv> {
  const resumeEnvId =
    typeof resumable.metadata?.[ISOLATION_ENV_ID_METADATA_KEY] === 'string'
      ? resumable.metadata[ISOLATION_ENV_ID_METADATA_KEY]
      : undefined;
  if (!resumeEnvId) {
    throw new Error(
      `Cannot resume container run '${resumable.id}': its isolation env id is ` +
        'missing from the run metadata. Start a fresh container run instead.'
    );
  }
  console.log(`Folder project — resuming container run (image ${image}).`);
  getLog().info({ envId: resumeEnvId, image }, 'workflow.resuming_in_container');
  try {
    return await backend.resumeEnv(resumeEnvId);
  } catch (resumeErr) {
    const err = resumeErr as Error;
    getLog().error({ err, envId: resumeEnvId }, 'workflow.container_resume_failed');
    throw new Error(classifyIsolationError(err));
  }
}
