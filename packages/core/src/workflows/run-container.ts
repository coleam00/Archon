/**
 * Container runs of a folder project: whether a start runs in a container and how its
 * container is set up for the run. The start drain prepares the container
 * (`resource-start-host`) and the CLI's resume restarts it; the engine tears it down when
 * the run ends (`releaseRunContainer`).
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
import { resolveProjectPaths } from '@archon/workflows/run-paths';
import type { ResolvedWorkflow } from '@archon/workflows/schemas/workflow';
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
