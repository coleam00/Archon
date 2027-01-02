/**
 * Container runs of a folder project: whether a start runs in a container and how its
 * container is set up for the run. The start drain prepares the container
 * (`resource-start-host`) and a resume on a surface that can restart it does so
 * (`restartRunContainer`); the engine settles it when the run ends (`releaseRunContainer`).
 */
import { mkdir } from 'node:fs/promises';
import {
  classifyIsolationError,
  ContainerBackend,
  resolveFolderBackend,
  type ContainerBackendConfig,
  type PreparedEnv,
} from '@archon/isolation';
import { createLogger } from '@archon/paths';
import { releaseRunContainer } from '@archon/workflows/container-gate';
import type { WorkflowDeps } from '@archon/workflows/deps';
import type { ExecuteWorkflowOptions } from '@archon/workflows/executor';
import { resolveProjectPaths } from '@archon/workflows/run-paths';
import {
  CONTAINER_ISOLATION_MARKER,
  ISOLATION_ENV_ID_METADATA_KEY,
} from '@archon/workflows/schemas/run-metadata';
import type { ResolvedWorkflow } from '@archon/workflows/schemas/workflow';
import type { WorkflowRun } from '@archon/workflows/schemas/workflow-run';
import type { ContainerConfig } from '../config/config-types';
import type { Codebase } from '../schemas/codebase';
import type { RunLiveOwner } from '../services/run-live-owner';
import type { WorkflowHost } from './host-store';

let cachedLog: ReturnType<typeof createLogger> | undefined;
const getLog = (): ReturnType<typeof createLogger> => (cachedLog ??= createLogger('run-container'));

/**
 * Default runner image when `.archon/config.yaml > container.image` is unset.
 * The build script (`bun run build:runner-image`) tags both
 * `archon-runner:<version>` and `archon-runner:latest`; defaulting to `latest`
 * always matches the most recently built image without coupling to the
 * dev-vs-binary version string. Operators pin `container.image` for reproducibility.
 */
const DEFAULT_RUNNER_IMAGE = 'archon-runner:latest';

/** The container a run executes in, as its start prepared it or its resume restarted it. */
export type RunContainer = { backend: ContainerBackend; envId: string } & Pick<
  PreparedEnv,
  'execContext' | 'overlayMode'
>;

/** What the engine is told about the container `workflow` executes in. */
export function containerRunOptions(
  { backend, envId, execContext, overlayMode }: RunContainer,
  workflow: Pick<ResolvedWorkflow, 'container'>
): Pick<ExecuteWorkflowOptions, 'execContext' | 'container'> {
  return {
    execContext,
    container: {
      envId,
      writeBack: workflow.container?.write_back ?? 'approve',
      backend,
      ...(overlayMode ? { overlayMode } : {}),
    },
  };
}

/**
 * Settle `container` for a process a signal ends, whose exit skips the engine's release. The
 * run's row decides; a stop the operator requested is recorded `cancelled` only after the exit.
 */
export async function releaseContainerOnSignal(
  deps: Pick<WorkflowDeps, 'store'>,
  runId: string,
  container: RunContainer | undefined,
  liveOwner: Pick<RunLiveOwner, 'isStopRequested'>
): Promise<void> {
  if (!container) return;
  const ending = liveOwner.isStopRequested() ? 'cancelled' : 'if-ended';
  await releaseRunContainer(deps, runId, container, ending);
}

/**
 * The container backend config from the merged `container` config, with its defaults
 * (bridge network, 4 GiB memory, 512 pids). The config file schema has already refused a
 * `network` other than `bridge`/`none` (no `docker run --network host`) and a count that
 * is not a positive integer.
 */
export function resolveContainerBackendConfig(
  cfg: ContainerConfig | undefined
): ContainerBackendConfig {
  return {
    image: cfg?.image?.trim() || DEFAULT_RUNNER_IMAGE,
    network: cfg?.network ?? 'bridge',
    memoryMb: cfg?.memoryMb ?? 4096,
    pidsLimit: cfg?.pidsLimit ?? 512,
  };
}

/**
 * Whether a folder project's fresh start runs in a container: the start's own choice, then
 * the workflow's `container.enabled`, then config `container.enabled` (default off).
 */
export function runsInContainer(
  override: boolean | undefined,
  workflow: Pick<ResolvedWorkflow, 'container'>,
  config: { container?: ContainerConfig } | undefined
): boolean {
  return override ?? workflow.container?.enabled ?? config?.container?.enabled ?? false;
}

/**
 * `$ARTIFACTS_DIR` is the run's output channel on both sides of the boundary, so it is
 * bound read-write at the same absolute path, beside the run's frozen source read-only.
 * Created here by the host user: a bind target Docker has to create itself would be owned
 * by root.
 */
export async function containerMounts(
  host: Pick<WorkflowHost, 'deps'>,
  codebase: Pick<Codebase, 'id' | 'default_cwd'>,
  run: { runId: string; sourceRoot: string }
): Promise<{ sourceMount: string; artifactsMount: string }> {
  const { artifactsDir } = await resolveProjectPaths(
    host.deps,
    codebase.default_cwd,
    run.runId,
    codebase.id
  );
  await mkdir(artifactsDir, { recursive: true });
  return { sourceMount: run.sourceRoot, artifactsMount: artifactsDir };
}

/** The folder backend seam's view of a project. */
export function folderCodebase(codebase: Pick<Codebase, 'id' | 'default_cwd' | 'name'>) {
  return {
    id: codebase.id,
    defaultCwd: codebase.default_cwd,
    name: codebase.name,
    kind: 'folder' as const,
  };
}

/**
 * Create the container a drained start runs in, over the run's frozen source and its
 * artifacts directory. The project's container config is read now, as setup executors read
 * theirs at execution. A config that does not load fails the start: it may carry the
 * container policy, so it is never read as "no config".
 */
export async function prepareRunContainer(
  host: Pick<WorkflowHost, 'deps' | 'records'>,
  codebase: Codebase,
  run: { runId: string; sourceRoot: string }
): Promise<{ backend: ContainerBackend; prepared: PreparedEnv }> {
  const config = await host.deps.loadConfig(codebase.default_cwd);
  const containerConfig = resolveContainerBackendConfig(config.container);
  const folder = folderCodebase(codebase);
  const backend = resolveFolderBackend(folder, {
    container: true,
    store: host.records.isolation,
    containerConfig,
  });
  getLog().info(
    { runId: run.runId, cwd: codebase.default_cwd, image: containerConfig.image },
    'workflow.running_in_container'
  );
  try {
    const prepared = await backend.prepare({
      codebase: folder,
      runId: run.runId,
      ...(await containerMounts(host, codebase, run)),
    });
    return { backend, prepared };
  } catch (error) {
    getLog().error({ err: error as Error, runId: run.runId }, 'workflow.container_prepare_failed');
    throw new Error(classifyIsolationError(error as Error), { cause: error });
  }
}

/**
 * Record on a still-pending run the container created for it, before the engine gets either: a
 * run that fails between this record and its claim is then known as a container run, so no
 * resume continues it on the host, and a later process can find the container. A start that
 * fails before its container is ready leaves no such record. Resolves with the run as recorded,
 * or unchanged when it has no container. Throws when the run is no longer pending, so call it
 * once whoever releases the container on a failed start knows about it.
 */
export async function recordRunContainer(
  { store }: Pick<WorkflowDeps, 'store'>,
  run: WorkflowRun,
  container: Pick<RunContainer, 'envId'> | undefined
): Promise<WorkflowRun> {
  if (!container) return run;
  const recorded = {
    [CONTAINER_ISOLATION_MARKER.key]: CONTAINER_ISOLATION_MARKER.value,
    [ISOLATION_ENV_ID_METADATA_KEY]: container.envId,
  };
  if (!(await store.updateWorkflowRunMetadataIfPending(run.id, recorded)))
    throw new Error(`Run '${run.id}' stopped being pending while its container was created.`);
  return { ...run, metadata: { ...run.metadata, ...recorded } };
}

/**
 * Restart the container `run` was paused or failed in, over the changes it kept. Call it only
 * once the engine admitted the resume, with the admitted run: a refused resume must leave the
 * container stopped. The run's record names the container; the config of its folder, read now,
 * supplies only the image and limits of one that has to be created again over the kept volume.
 * When that volume is gone too, this throws instead of starting from an empty overlay.
 *
 * A resume that only settles the write-back restarts it as well, although no node may run.
 */
export async function restartRunContainer(
  host: Pick<WorkflowHost, 'deps' | 'records'>,
  run: WorkflowRun,
  cwd: string
): Promise<{ cwd: string; container: RunContainer }> {
  const envId = run.metadata[ISOLATION_ENV_ID_METADATA_KEY];
  if (typeof envId !== 'string' || envId === '')
    throw new Error(
      `Cannot resume container run '${run.id}': its isolation env id is ` +
        'missing from the run metadata. Start a fresh container run instead.'
    );
  const config = resolveContainerBackendConfig((await host.deps.loadConfig(cwd)).container);
  const backend = new ContainerBackend({ store: host.records.isolation, config });
  getLog().info({ runId: run.id, envId, image: config.image }, 'workflow.resuming_in_container');
  try {
    const { cwd: folder, execContext, overlayMode } = await backend.resumeEnv(envId);
    return { cwd: folder, container: { backend, envId, execContext, overlayMode } };
  } catch (error) {
    getLog().error({ err: error as Error, runId: run.id }, 'workflow.container_resume_failed');
    throw new Error(classifyIsolationError(error as Error), { cause: error });
  }
}
