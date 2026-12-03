/**
 * Run and artifact paths: where one workflow run's artifacts, transcript and
 * frozen workflow source live inside its project's storage.
 */

import { dirname, join } from 'path';
import { isInsideArchonHome } from './home-paths';
import {
  getFolderProjectArtifactsPath,
  getProjectArtifactsPath,
  getProjectRoot,
  getProjectStoragePaths,
  getStoragePathsForRoot,
  resolveProjectStorageKey,
  sanitizeScopeSegment,
} from './project-paths';
import type { ProjectStorageKey } from './project-paths';

/**
 * A run id: a UUID, or 32 hex characters on SQLite rows written before ids had dashes.
 * The one shape a run's on-disk paths are keyed by, so a name that does not match it was
 * not made for a run.
 */
export const RUN_ID_PATTERN =
  /^(?:[0-9a-f]{32}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/;

/**
 * Get the artifacts directory for a specific workflow run.
 * Returns: ~/.archon/workspaces/owner/repo/artifacts/runs/{id}/
 */
export function getRunArtifactsPath(owner: string, repo: string, workflowRunId: string): string {
  return join(getProjectArtifactsPath(owner, repo), 'runs', workflowRunId);
}

/**
 * Get the log file path for a specific workflow run.
 * Returns: ~/.archon/workspaces/owner/repo/logs/{id}.jsonl
 */
export function getRunLogPath(owner: string, repo: string, workflowRunId: string): string {
  return getRunLogPathForRoot(getProjectRoot(owner, repo), workflowRunId);
}

/**
 * Get the stable cross-invocation artifact scope directory for a workflow +
 * scope key (the conversation UUID — the same key `persist_session` uses).
 * Lives alongside the per-run `runs/` layout under the same artifacts root, so
 * it works for repo projects, folder projects, and unregistered-cwd fallbacks:
 *
 *   <artifactsRoot>/scopes/<workflow>/<scope>/
 *
 * Unlike `runs/<id>/`, this path is identical across invocations of the same
 * workflow in the same scope — it is the durable location a later invocation
 * (e.g. a cold session resume) can read prior typed artifacts from.
 */
export function getScopeArtifactsPath(
  artifactsRoot: string,
  workflowName: string,
  scopeKey: string
): string {
  return join(
    artifactsRoot,
    'scopes',
    sanitizeScopeSegment(workflowName),
    sanitizeScopeSegment(scopeKey)
  );
}

/**
 * Resolve the durable project root for a persisted run.
 *
 * A trusted persisted root preserves the run's original project identity. An
 * out-of-tree root is stale or corrupt, so readers re-derive the project under
 * the current ARCHON_HOME when the run still has a codebase row.
 */
export function resolveRunStorageRoot(
  run: { output_root?: string | null },
  codebase: { kind?: string | null; name: string; default_cwd: string } | null | undefined
): string | null {
  if (run.output_root && isInsideArchonHome(run.output_root)) return run.output_root;
  if (!codebase?.name) return null;
  return getProjectStoragePaths(resolveProjectStorageKey(codebase, codebase.default_cwd)).root;
}

/**
 * Get the artifacts directory for one run of a project, for any storage key.
 * Equivalent to {@link getRunArtifactsPath} / {@link getFolderRunArtifactsPath}
 * for their respective kinds, and the only way to get it for `'cwd'`.
 */
export function getRunArtifactsDirForKey(key: ProjectStorageKey, workflowRunId: string): string {
  return getRunArtifactsDirForRoot(getProjectStoragePaths(key).root, workflowRunId);
}

/**
 * Get a run's artifacts directory from an already-resolved project root — the
 * branch taken when a run's `output_root` was persisted at start.
 *
 * This is the single place the `<artifactsRoot>/runs/<id>` layout is composed
 * for the persisted-root path, and it is deliberately shared by the WRITER
 * (the executor, which creates the directory) and the READERS (the artifact
 * routes and the CLI). Those drifting apart is #2200's own bug one level down:
 * a run would write its output somewhere no reader looks.
 */
export function getRunArtifactsDirForRoot(root: string, workflowRunId: string): string {
  return join(getStoragePathsForRoot(root).artifactsRoot, 'runs', workflowRunId);
}

/**
 * The engine-private child of a run's artifacts directory.
 *
 * The executor keeps its own bookkeeping here — typed-artifact listings, node
 * output spills — so a workflow's own files stay at the root of
 * `$ARTIFACTS_DIR`. Its `scratch` child ({@link getRunScratchDir}) is the one
 * place under it a workflow writes to. It is the single name shared by the WRITERS that put state
 * under it and the READERS that list a run's artifacts for a person: a writer
 * that chose its own name would land in a listing no reader excludes.
 */
export const RUN_ARTIFACTS_ENGINE_SUBDIR = '.archon';

/**
 * A run's scratch directory: `$ARTIFACTS_DIR/.archon/scratch`. A workflow puts
 * throwaway checkouts, dependency installs and other reproducible bulk here,
 * and Archon removes it once the run is completed, failed or cancelled and
 * nothing of the run can still write there (`@archon/workflows/run-scratch`).
 * It also holds each node invocation's own scratch ({@link getNodeScratchDir}),
 * which is removed earlier, when that invocation ends.
 * Evidence a later node or the operator reads goes anywhere else in
 * `$ARTIFACTS_DIR`, which is kept unless its containing descendant directory carries
 * a regular CACHEDIR.TAG beginning with the standard signature. Tagged caches are
 * released alongside scratch; the artifacts root itself is always retained.
 */
export function getRunScratchDir(artifactsDir: string): string {
  return join(artifactsDir, RUN_ARTIFACTS_ENGINE_SUBDIR, 'scratch');
}

/**
 * One node invocation's scratch directory, `$NODE_SCRATCH_DIR`:
 * `<run scratch>/nodes/<invocation-id>`. The engine creates it before the node runs and
 * removes it, with the git worktrees under it, when the invocation completes, fails or is
 * skipped. Keeping it under the run's scratch makes run-end release the backstop for an
 * invocation that never reached its end.
 */
export function getNodeScratchDir(artifactsDir: string, invocationId: string): string {
  return join(getNodeScratchRoot(artifactsDir), invocationId);
}

/** The directory holding every node invocation's scratch: `<run scratch>/nodes`. */
export function getNodeScratchRoot(artifactsDir: string): string {
  return join(getRunScratchDir(artifactsDir), 'nodes');
}

/**
 * Whether an entry in a run's artifacts directory is the engine's own store,
 * which every listing shown to a person (CLI `workflow get`, the console's
 * artifacts route) leaves out. `parentRel` is the entry's parent directory
 * relative to `$ARTIFACTS_DIR`, `''` at the root.
 *
 * Only the root child is engine-owned. Any other name, dot-prefixed or not and
 * at any depth, was written by the workflow and is its output, so it is listed.
 */
export function isRunArtifactsEngineEntry(parentRel: string, name: string): boolean {
  return parentRel === '' && name === RUN_ARTIFACTS_ENGINE_SUBDIR;
}

/** Get a run's JSONL transcript from an already-resolved project root. */
export function getRunLogPathForRoot(root: string, workflowRunId: string): string {
  return join(getStoragePathsForRoot(root).logsDir, `${workflowRunId}.jsonl`);
}

/**
 * Get a run's frozen workflow source directory from an already-resolved project root:
 * `<workflowSourceRoot>/runs/<id>`. The same `runs/<id>` shape as artifacts, keyed by
 * the same run id, so one run's source and output are siblings under one project.
 *
 * A run captured by a current build holds a directory link here into the project's shared
 * store ({@link getWorkflowSourceStoreDirForRoot}); a run captured before the store existed
 * holds its own copy. Readers go through this path either way. The link is also the run's
 * reference to its store entry: removing it is what releases the entry.
 */
export function getRunWorkflowSourceDirForRoot(root: string, workflowRunId: string): string {
  return join(getStoragePathsForRoot(root).workflowSourceRoot, 'runs', workflowRunId);
}

/**
 * The project's shared store of frozen workflow sources: `<workflowSourceRoot>/store`. Each
 * entry is one capture, named by its content key, and every run that captured the same
 * bytes links to it from {@link getRunWorkflowSourceDirForRoot}.
 */
export function getWorkflowSourceStoreDirForRoot(root: string): string {
  return join(getStoragePathsForRoot(root).workflowSourceRoot, 'store');
}

/**
 * The store a run's source directory ({@link getRunWorkflowSourceDirForRoot}) links into, from
 * that directory alone: a run's record names its source directory, not its project root.
 */
export function getWorkflowSourceStoreDirForRunDir(runSourceDir: string): string {
  return join(dirname(dirname(runSourceDir)), 'store');
}

/**
 * Get the artifacts directory for a specific folder-project workflow run.
 * Returns: ~/.archon/workspaces/_folder/<slug>/artifacts/runs/{id}/
 */
export function getFolderRunArtifactsPath(slug: string, workflowRunId: string): string {
  return join(getFolderProjectArtifactsPath(slug), 'runs', workflowRunId);
}
