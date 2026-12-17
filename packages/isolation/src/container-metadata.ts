/**
 * What a container environment's tracking row records, and the one reader of a removal
 * that failed on it. `ContainerBackend` writes the row; attention reads the failure.
 */
import type { ContainerTeardownFailure, OverlayMode } from '@archon/workflows/container-context';
import type { IsolationEnvironmentRow } from './types';

/**
 * Metadata persisted on the `isolation_environments` row for a container env.
 * `resourceId` is the stable handle used for container/volume names + the
 * `env-id` label; `destroy()` reads `containerId`/`volume` back off the row.
 */
export type ContainerEnvMetadata = {
  containerId: string;
  containerName: string;
  volume: string;
  image: string;
  resourceId: string;
  workspacePath: string;
  /** Overlay mode that actually mounted (`fuse` = unprivileged; `native` = CAP_SYS_ADMIN). */
  overlayMode: OverlayMode;
  /**
   * Host path of the run's frozen workflow source, bind-mounted read-only at the SAME
   * absolute path inside the container.
   *
   * Persisted because `resumeEnv` may have to recreate a container over the surviving
   * volume, and a recreated container without this mount would resolve nothing: every
   * named script would be missing at a path the run's own metadata says is fine.
   */
  sourceMount?: string;
  /**
   * Host path of the run's artifacts directory, bind-mounted read-write at the SAME
   * absolute path. Persisted for the same reason as `sourceMount`, and so the ownership
   * hand-back on suspend and destroy knows which host tree the container wrote into, and
   * destroy which run's scratch to remove.
   */
  artifactsMount?: string;
  /** The run the environment was prepared for (`BackendPrepareRequest.runId`). */
  runId?: string;
  /**
   * The last failed removal, written by `destroy` before it throws. A container whose row
   * is still active with this set is a leak attention lists (`readContainerTeardownFailure`);
   * the row leaves that list once a later `destroy` marks it destroyed.
   */
  teardownFailure?: { error: string; at: string };
};

/**
 * The removal failure recorded on a container environment that is still active, or
 * undefined: a worktree, a destroyed container, or one whose removal never failed.
 */
export function readContainerTeardownFailure(
  row: IsolationEnvironmentRow
): ContainerTeardownFailure | undefined {
  if (row.provider !== 'container' || row.status !== 'active') return undefined;
  const meta = row.metadata as Partial<ContainerEnvMetadata>;
  const failure = meta.teardownFailure;
  if (typeof failure?.error !== 'string' || typeof failure.at !== 'string') return undefined;
  return {
    envId: row.id,
    codebaseId: row.codebase_id,
    runId: typeof meta.runId === 'string' ? meta.runId : null,
    containerName: typeof meta.containerName === 'string' ? meta.containerName : null,
    error: failure.error,
    failedAt: failure.at,
  };
}
