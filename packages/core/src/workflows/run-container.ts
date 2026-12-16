/**
 * Container runs of a folder project: whether a start runs in a container, how its
 * container is set up for the run, and when a settled run's container is torn down. The
 * start drain uses this for every start (`resource-start-host`); the CLI's in-process launch
 * imports the same pieces until it moves onto the drain.
 */
import { mkdir } from 'node:fs/promises';
import {
  classifyIsolationError,
  resolveFolderBackend,
  type ContainerBackend,
  type ContainerBackendConfig,
  type PreparedEnv,
} from '@archon/isolation';
import { createLogger } from '@archon/paths';
import { getWorkflowEventEmitter } from '@archon/workflows/event-emitter';
import { resolveProjectPaths } from '@archon/workflows/run-paths';
import type { ResolvedWorkflow } from '@archon/workflows/schemas/workflow';
import { isTerminalRunStatus } from '@archon/workflows/schemas/run-status';
import type { ContainerConfig } from '../config/config-types';
import type { Codebase } from '../schemas/codebase';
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
 * H2: a container run has an UNRESOLVED write-back when its overlay diff was raised
 * for review (`pending_writeback` set) but never applied or discarded
 * (`writeback_resolved !== true`). This happens on a failed/partial apply, or an apply
 * whose outcome is unknown after a crash. Teardown must PRESERVE the container+volume in
 * this state (the overlay may be the only copy of the changes) rather than destroy it.
 */
export function hasUnresolvedWriteback(metadata: Record<string, unknown> | undefined): boolean {
  if (!metadata) return false;
  return metadata.pending_writeback !== undefined && metadata.writeback_resolved !== true;
}

type RunStore = WorkflowHost['deps']['store'];

/**
 * Whether a settled run's write-back is still un-applied. FAIL CLOSED (R2-F1): if the
 * run's metadata cannot be read, whether an un-applied write-back is pending is unknown
 * — answer true so the volume, which may be the only copy of the changes, is kept and
 * surfaced like an unresolved write-back.
 */
export async function readUnresolvedWriteback(
  store: RunStore,
  runId: string,
  envId: string
): Promise<boolean> {
  try {
    const finalRun = await store.getWorkflowRun(runId);
    return hasUnresolvedWriteback(finalRun?.metadata);
  } catch (lookupErr) {
    getLog().error(
      { err: lookupErr as Error, envId, runId },
      'workflow.teardown_run_lookup_failed'
    );
    return true;
  }
}

/**
 * Destroy a settled run's container and record it. Returns the error of a GENUINE docker
 * failure (destroy is idempotent on not-found) so the caller can surface it: a leaked
 * container is privileged.
 */
export async function destroyRunContainer(
  store: RunStore,
  backend: ContainerBackend,
  envId: string,
  runId: string | undefined
): Promise<Error | undefined> {
  try {
    await backend.destroy(envId);
  } catch (destroyErr) {
    getLog().error({ err: destroyErr as Error, envId }, 'workflow.container_destroy_failed');
    return destroyErr as Error;
  }
  // Persist a container_destroyed event (console timeline) and emit for any live
  // subscriber. No runId on a pre-result throw path: skip the event, still destroy.
  if (runId) {
    getWorkflowEventEmitter().emit({ type: 'container_lifecycle', runId, phase: 'destroyed' });
    await store
      .createWorkflowEvent({
        workflow_run_id: runId,
        event_type: 'container_destroyed',
        step_name: 'container',
        data: {},
      })
      .catch((eventErr: Error) => {
        getLog().warn(
          { err: eventErr, runId },
          'workflow.container_destroyed_event_persist_failed'
        );
      });
  }
  return undefined;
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
      ...(await containerMounts(host, codebase, run)),
    });
    return { backend, prepared };
  } catch (error) {
    getLog().error({ err: error as Error, runId: run.runId }, 'workflow.container_prepare_failed');
    throw new Error(classifyIsolationError(error as Error), { cause: error });
  }
}

/**
 * Tear down a drained run's container once the run has ended, or keep it: a paused run
 * continues in it, and a run whose write-back never resolved keeps the overlay that may be
 * the only copy of its changes. A run that cannot be read keeps it too (fail closed).
 */
export async function settleRunContainer(
  host: Pick<WorkflowHost, 'deps'>,
  runId: string,
  container: { backend: ContainerBackend; envId: string }
): Promise<void> {
  const { backend, envId } = container;
  let ended = false;
  try {
    const run = await host.deps.store.getWorkflowRun(runId);
    ended =
      run !== null && isTerminalRunStatus(run.status) && !hasUnresolvedWriteback(run.metadata);
  } catch (error) {
    getLog().error({ err: error as Error, envId, runId }, 'workflow.teardown_run_lookup_failed');
  }
  if (!ended) {
    getLog().info({ envId, runId }, 'workflow.container_preserved');
    return;
  }
  // A failure is logged at error level by the destroy; it does not change the run's result.
  await destroyRunContainer(host.deps.store, backend, envId, runId);
}
