/**
 * Release scratch: a node invocation's own when it ends, and a terminal run's whole
 * scratch and tagged artifact caches when the run ends.
 *
 * `releaseNodeScratch` removes one invocation's `$NODE_SCRATCH_DIR` once that invocation
 * has completed, failed or been skipped; the layer walker calls it, so the invocation's
 * own processes have ended, and also when a resumed run skips or replays an invocation
 * that a prior pass left suspended. Run-end release below
 * stays the backstop for an invocation that never got there (interrupted, or its
 * process died).
 *
 * Scratch is removed only once the run is terminal and nothing of it can still write
 * into it. `releaseRunScratch` proves the second half itself (`nothingCanWrite`): no run hold
 * names the run, and its recorded execution owner must be this process, no longer executing
 * the run, or a process on this host that no longer exists. A run can be terminal while its executor still runs
 * nodes: `halt` or a fan-out cancel commits while they write, a
 * wait pauses its run while sibling nodes in the same layer still execute, and a CLI
 * stopped by a signal records `failed` while its executor still unwinds.
 * - The executor releases scratch when it exits and the run is terminal; its nodes have
 *   stopped by then. A host may defer deletion until it reports the settled outcome,
 *   then drain cleanup before sleeping or shutting down.
 * - An operator's cancel, abandon and conversation reset release what the runs they ended used
 *   through `releaseEndedRun`, and so does a parent's executor when it carries out a requested
 *   cancel of a sub-run no process executes. Where the owner proof fails, scratch is kept: an
 *   owner on another host, a recorded owner process still alive, or commands a run hold is set
 *   for.
 * - A fan-out that ends a paused child whose item is gone (`endOrphan`) releases nothing, so that
 *   child's scratch stays.
 * - A container run is skipped by all of these: its container mounts the artifacts
 *   directory and lives past the terminal write. The container backend calls
 *   `removeRunScratch` once the container is removed.
 *
 * Scratch and descendant directories carrying a valid CACHEDIR.TAG are disposable;
 * untagged evidence and the artifacts root are retained. Git worktrees a node added
 * under scratch are removed from the run's repository first, so their registrations
 * do not outlive their files. At run end a container run's are not: they live in the
 * container's git, which container teardown removes with the container. A node's own
 * scratch in a live container is deregistered through that container's git.
 */

import { hostname } from 'node:os';
import { lstat, open, readdir, realpath } from 'node:fs/promises';
import { basename, dirname, join, relative } from 'node:path';
import { execFileAsync, GitFailure } from '@archon/git';
import { runWorktreeCommand, type RepoWithRunner } from '@archon/git/worktree-command';
import { createLogger } from '@archon/paths';
import { isPidProvablyGone } from '@archon/paths/process-owner';
import { removeTree } from '@archon/paths/writable-tree';
import {
  getNodeScratchDir,
  getNodeScratchRoot,
  getRunArtifactsDirForRoot,
  getRunScratchDir,
  isPathInside,
  resolveRunStorageRoot,
} from '@archon/paths/archon-paths';
import type { ExecutionContext } from '@archon/provider-contract';
import { isRunHeld } from './run-hold';
import { isContainerRun, readExecutionOwner, type WorkflowRun } from './schemas/workflow-run';
import { probeContainerMarker } from './checkout-observation';
import type { WorkflowDeps } from './deps';
import type { IWorkflowStore } from './store';
import { buildSubprocessDockerArgs } from './subprocess';

let cachedLog: ReturnType<typeof createLogger> | undefined;
function getLog(): ReturnType<typeof createLogger> {
  if (!cachedLog) cachedLog = createLogger('workflow.run-scratch');
  return cachedLog;
}

type ScratchRun = Pick<WorkflowRun, 'id' | 'output_root' | 'working_path' | 'metadata'>;

/** Executions of each run in progress in this process; a run can re-enter itself. */
const executingHere = new Map<string, number>();

/**
 * Count `runId` as executing in this process until the returned function is called. The
 * executor holds it while the run's nodes can run, so a release in the same process can
 * tell an executor that is still running from one that has exited.
 */
export function enterRunExecution(runId: string): () => void {
  executingHere.set(runId, (executingHere.get(runId) ?? 0) + 1);
  return () => {
    const count = (executingHere.get(runId) ?? 1) - 1;
    if (count > 0) executingHere.set(runId, count);
    else executingHere.delete(runId);
  };
}

/**
 * True only when no executor of `run` can still be running: its recorded execution owner
 * is this process and it is not executing the run, or a process on this host that no
 * longer exists. Every executor stamps the runs it executes, a sub-run or a parent
 * resumed in its child's process included, so the record names the process that last
 * ran the run's nodes. A reused pid reads as alive and keeps scratch.
 */
export function noExecutorCanWrite(run: Pick<WorkflowRun, 'id' | 'metadata'>): boolean {
  const owner = readExecutionOwner(run.metadata);
  if (owner?.host !== hostname()) return false;
  if (owner.pid === process.pid) return !executingHere.has(run.id);
  return isPidProvablyGone(owner.pid);
}

/**
 * True only when nothing of the ended `run` can still write its files: no executor
 * (`noExecutorCanWrite`), and no command a run hold is set for (`isRunHeld`). Whoever releases
 * what an ended run used asks here, so a held run keeps it for the operator who looks into it.
 */
export async function nothingCanWrite(
  store: Parameters<typeof isRunHeld>[0],
  run: Pick<WorkflowRun, 'id' | 'metadata'>
): Promise<boolean> {
  return noExecutorCanWrite(run) && !(await isRunHeld(store, run.id));
}

/**
 * Remove a terminal run's scratch once nothing of it can still write there
 * (`nothingCanWrite`). The caller guarantees the run is terminal. Never throws: the status
 * write is authoritative. Each scratch or cache that stayed because it could not be judged or
 * removed is logged and returned as one line, as is each worktree Git still has registered
 * (`deregisterScratchWorktrees`); scratch kept for a writer or a hold is not.
 */
export async function releaseRunScratch(
  store: Parameters<typeof nothingCanWrite>[0],
  run: ScratchRun
): Promise<string[]> {
  if (isContainerRun(run)) {
    getLog().debug({ workflowRunId: run.id }, 'run_scratch.left_to_container_teardown');
    return [];
  }
  try {
    if (!(await nothingCanWrite(store, run))) {
      getLog().debug({ workflowRunId: run.id }, 'run_scratch.kept_for_writer');
      return [];
    }
  } catch (err) {
    getLog().warn({ workflowRunId: run.id, err }, 'run_scratch.writer_check_failed');
    return [
      `Run ${run.id} kept its scratch, because it is unknown whether it is held: ${String(err)}`,
    ];
  }
  // A row with no trusted output_root (created before the column existed, or on the
  // identity_unresolved path) has no locatable artifacts directory, so nothing is removed.
  const root = resolveRunStorageRoot(run, null);
  if (!root) {
    getLog().debug({ workflowRunId: run.id }, 'run_scratch.no_storage_root');
    return [];
  }
  const artifactsDir = getRunArtifactsDirForRoot(root, run.id);
  const logContext = { workflowRunId: run.id };
  // Git removes worktree files too, so capture tags and allocation before deregistration.
  const caches = await discoverTaggedCaches(artifactsDir, logContext);
  const registered: string[] = [];
  if (
    run.working_path !== null &&
    (await scratchParentIsDirectory(artifactsDir, logContext)) &&
    (await isDirectory(getRunScratchDir(artifactsDir), logContext))
  ) {
    registered.push(
      ...(await deregisterScratchWorktrees(
        run.working_path,
        getRunScratchDir(artifactsDir),
        logContext
      ))
    );
  }
  const failures = await removeScratchAndCaches(artifactsDir, logContext, caches);
  return [
    ...registered.map(line => `Run ${run.id}: ${line}`),
    ...failures.map(({ path, error }) => `Run ${run.id} kept ${path}: ${String(error)}`),
  ];
}

/**
 * Release what a run an operator ended used: its scratch, then its recorded verification images.
 * For the call that recorded the end, and only when its write won.
 *
 * The row is read here, after the end: the caller's was read before it, and another process may
 * have resumed the run in between. Nobody can claim the ended run, so this row names its last
 * executor, which `nothingCanWrite` judges. Never throws: the recorded end stands, and what the
 * two releases could not remove or judge is logged and returned, one line each, for the operator.
 */
export async function releaseEndedRun(
  {
    store,
    releaseRunResources,
  }: Pick<WorkflowDeps, 'releaseRunResources'> & {
    store: Pick<IWorkflowStore, 'getWorkflowRun' | 'listHolds' | 'getRunAncestry'>;
  },
  runId: string
): Promise<string[]> {
  const warnings: string[] = [];
  try {
    const run = await store.getWorkflowRun(runId);
    if (!run) return [];
    warnings.push(...(await releaseRunScratch(store, run)));
  } catch (err) {
    getLog().warn({ workflowRunId: runId, err }, 'run_scratch.ended_run_lookup_failed');
    warnings.push(
      `Run ${runId} kept its scratch, because its row could not be read: ${String(err)}`
    );
  }
  try {
    warnings.push(...((await releaseRunResources?.(runId)) ?? []));
  } catch (err) {
    getLog().warn({ workflowRunId: runId, err }, 'run_resources.release_failed');
    warnings.push(`Run ${runId} retained verification images: ${String(err)}`);
  }
  return warnings;
}

/**
 * Remove one node invocation's scratch directory, deregistering the git worktrees under
 * it from `repoPath` first. In a container run the node registered them in the
 * container's git, at the same absolute paths, so they are deregistered there. Never
 * throws: a failed release is logged and the node's result stands; run-end release
 * retries the removal.
 *
 * Nothing is touched unless every directory from `artifactsDir` down to the node-scratch
 * root is a real directory: through a linked ancestor, the path would name files and
 * worktrees outside the run. A link in place of the invocation's own directory is removed
 * without following it.
 */
export async function releaseNodeScratch({
  artifactsDir,
  invocationId,
  repoPath,
  execContext,
  logContext,
}: {
  artifactsDir: string;
  invocationId: string;
  repoPath: string;
  execContext: ExecutionContext;
  logContext: Record<string, unknown>;
}): Promise<void> {
  const scratchDir = getNodeScratchDir(artifactsDir, invocationId);
  try {
    const stat = await lstat(scratchDir).catch((error: unknown) => {
      if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return undefined;
      throw error;
    });
    if (!(await nodeScratchRootIsDirectory(artifactsDir, logContext))) {
      if (stat) {
        getLog().warn({ ...logContext, path: scratchDir }, 'node_scratch.ancestor_not_directory');
      }
      return;
    }
    // Git is asked even when the directory is empty or gone: a node that deleted a
    // worktree's files left its registration behind, and only Git knows it. A link in
    // place of the directory is never followed, so it is only removed.
    if (!stat || stat.isDirectory()) {
      const repo =
        execContext.kind === 'container'
          ? await containerRepo(execContext, repoPath, logContext)
          : repoPath;
      if (repo) await deregisterScratchWorktrees(repo, scratchDir, logContext);
    }
    await removeTree(scratchDir);
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return;
    getLog().warn({ ...logContext, err: error, path: scratchDir }, 'node_scratch.remove_failed');
  }
}

/**
 * Remove a worktree the engine itself added at `dir` under a run's scratch, its registration
 * in the repository of `repoPath` first. Never throws: run-end release retries the removal.
 */
export async function releaseScratchWorktree(
  repoPath: string,
  dir: string,
  logContext: Record<string, unknown>
): Promise<void> {
  await deregisterScratchWorktrees(repoPath, dir, logContext);
  await removeTree(dir).catch((err: unknown) => {
    getLog().warn({ ...logContext, err, path: dir }, 'run_scratch.remove_failed');
  });
}

/**
 * Whether `artifactsDir`, its engine child, the run's scratch and the node-scratch root
 * are all real directories, links rejected. Creation checks it too, so a node is never
 * handed a directory outside the run.
 */
export async function nodeScratchRootIsDirectory(
  artifactsDir: string,
  logContext: Record<string, unknown>
): Promise<boolean> {
  return (
    (await scratchParentIsDirectory(artifactsDir, logContext)) &&
    (await isDirectory(getRunScratchDir(artifactsDir), logContext)) &&
    (await isDirectory(getNodeScratchRoot(artifactsDir), logContext))
  );
}

/**
 * The repository as git in the run's container sees it, or undefined when the container's
 * checkout is not a repository (a folder project), which has no worktrees to deregister. The
 * container's own failures are not that answer: they are logged and nothing is deregistered.
 */
async function containerRepo(
  execContext: Extract<ExecutionContext, { kind: 'container' }>,
  repoPath: string,
  logContext: Record<string, unknown>
): Promise<RepoWithRunner | undefined> {
  const marker = await probeContainerMarker(repoPath, execContext);
  if (marker === 'none') return undefined;
  if (marker === 'failed') {
    getLog().warn({ ...logContext, path: repoPath }, 'run_scratch.container_probe_failed');
    return undefined;
  }
  return {
    path: repoPath,
    git: (args, timeout) =>
      execFileAsync(
        'docker',
        buildSubprocessDockerArgs(execContext, 'git', ['-C', repoPath, ...args], {
          cwd: repoPath,
          env: {},
        }),
        { timeout }
      ),
  };
}

/**
 * Remove the git worktrees a node added under `scratchDir` from the repository of the
 * run's checkout, so deleting their files leaves no registration behind in it. Only
 * worktrees whose resolved path is `scratchDir` or inside it are touched: never the run's
 * checkout or any other worktree. Each is removed by path; `git worktree prune` is never
 * run, because it would also drop unrelated registrations whose checkouts are missing. A
 * worktree of another repository is not found here; its files are still deleted with the
 * rest of scratch. Returns one line for each worktree Git still has registered, or one
 * that Git could not list them.
 */
async function deregisterScratchWorktrees(
  repo: string | RepoWithRunner,
  scratchDir: string,
  logContext: Record<string, unknown>
): Promise<string[]> {
  // The caller still deletes the files after a failure below. That is safe: a registration
  // whose checkout is gone holds no work. `git worktree prune` drops it, unless a lock keeps it.
  // Keeping scratch instead would keep the run's bulk on disk.
  const left: string[] = [];
  const warn = (path: string, error: unknown, text: string): void => {
    left.push(`${text}: ${String(error)}`);
    getLog().warn({ ...logContext, err: error, path }, 'run_scratch.worktree_deregister_failed');
  };
  try {
    // Git prints resolved paths, so the scratch directory is resolved to compare. A
    // container mounts it at the path as given, so that form is matched too.
    // The parent is resolved, not `scratchDir` itself, which a node may have deleted.
    const roots = [scratchDir, join(await realpath(dirname(scratchDir)), basename(scratchDir))];
    const listing = await runWorktreeCommand(repo, { run: 'list' });
    for (const field of listing.split('\0')) {
      if (!field.startsWith('worktree ')) continue;
      const path = field.slice('worktree '.length);
      if (!roots.some(root => isPathInside(root, path, { includeRoot: true }))) continue;
      // A scratch worktree is throwaway, and uncommitted changes must not keep it.
      await runWorktreeCommand(repo, { run: 'remove', path, force: 'uncommitted' }).catch(
        (error: unknown) => {
          warn(
            path,
            error,
            `Git still has the worktree at ${path} registered, which keeps its branch from being deleted`
          );
        }
      );
    }
  } catch (error) {
    // A run outside a git repository has no worktrees to deregister.
    if (error instanceof GitFailure && error.kind === 'not_repository') return [];
    warn(scratchDir, error, `Git may still have worktrees under ${scratchDir} registered`);
  }
  return left;
}

/**
 * Remove `artifactsDir`'s scratch child and validly tagged descendant caches. The caller
 * guarantees the run is terminal and nothing of it can still write into `artifactsDir`.
 * Never throws; failures are logged with `logContext`.
 *
 * `removeTree` does not follow symlinks inside the tree, so a link a node left in scratch is
 * removed, not its target.
 */
export async function removeRunScratch(
  artifactsDir: string,
  logContext: Record<string, unknown>
): Promise<void> {
  const caches = await discoverTaggedCaches(artifactsDir, logContext);
  await removeScratchAndCaches(artifactsDir, logContext, caches);
}

type TaggedCache = { path: string; estimatedFreedBytes: number | null };
type FailedRemoval = { path: string; error: unknown };

async function removeScratchAndCaches(
  artifactsDir: string,
  logContext: Record<string, unknown>,
  caches: TaggedCache[]
): Promise<FailedRemoval[]> {
  const failures: FailedRemoval[] = [];
  for (const cache of caches)
    failures.push(...(await removeCache(cache, artifactsDir, logContext)));
  const scratchDir = getRunScratchDir(artifactsDir);
  try {
    for (const parent of [artifactsDir, dirname(scratchDir)])
      if (!(await readsAsDirectory(parent))) return failures;
    await removeTree(scratchDir);
  } catch (error) {
    getLog().warn({ ...logContext, err: error, path: scratchDir }, 'run_scratch.remove_failed');
    failures.push({ path: scratchDir, error });
  }
  return failures;
}

const cacheSignature = Buffer.from('Signature: 8a477f597d28d172789f06886806bc55');

function isMissing(error: unknown): boolean {
  return error instanceof Error && 'code' in error && error.code === 'ENOENT';
}

function warnFilesystem(error: unknown, path: string, logContext: Record<string, unknown>): void {
  if (isMissing(error)) return;
  getLog().warn({ ...logContext, err: error, path }, 'run_scratch.inspect_failed');
}

/** Whether `path` is a real directory, links rejected. Throws when that cannot be read. */
async function readsAsDirectory(path: string): Promise<boolean> {
  try {
    return (await lstat(path)).isDirectory();
  } catch (error) {
    if (isMissing(error)) return false;
    throw error;
  }
}

async function isDirectory(path: string, logContext: Record<string, unknown>): Promise<boolean> {
  try {
    return await readsAsDirectory(path);
  } catch (error) {
    warnFilesystem(error, path, logContext);
    return false;
  }
}

// Writer ordering excludes our own mutations. These checks reject existing links;
// they do not defend against a hostile outside process swapping ancestors afterward.
async function scratchParentIsDirectory(
  artifactsDir: string,
  logContext: Record<string, unknown>
): Promise<boolean> {
  return (
    (await isDirectory(artifactsDir, logContext)) &&
    (await isDirectory(dirname(getRunScratchDir(artifactsDir)), logContext))
  );
}

async function hasCacheTag(path: string, logContext: Record<string, unknown>): Promise<boolean> {
  const tag = join(path, 'CACHEDIR.TAG');
  try {
    if (!(await lstat(tag)).isFile()) return false;
    const file = await open(tag, 'r');
    try {
      const prefix = Buffer.alloc(cacheSignature.length);
      const { bytesRead } = await file.read(prefix, 0, prefix.length, 0);
      return bytesRead === prefix.length && prefix.equals(cacheSignature);
    } finally {
      await file.close();
    }
  } catch (error) {
    warnFilesystem(error, tag, logContext);
    return false;
  }
}

async function estimateCacheBytes(path: string): Promise<number> {
  const pending = [path];
  const seen = new Set<string>();
  let bytes = 0;
  while (pending.length) {
    const current = pending.pop();
    if (current === undefined) break;
    const stat = await lstat(current);
    const key = `${stat.dev}:${stat.ino}`;
    if (seen.has(key)) continue;
    seen.add(key);
    bytes += stat.blocks * 512;
    if (stat.isDirectory()) {
      for (const name of await readdir(current)) pending.push(join(current, name));
    }
  }
  return bytes;
}

async function measureCache(
  path: string,
  logContext: Record<string, unknown>
): Promise<TaggedCache> {
  try {
    return { path, estimatedFreedBytes: await estimateCacheBytes(path) };
  } catch (error) {
    getLog().warn({ ...logContext, err: error, path }, 'run_scratch.cache_measure_failed');
    return { path, estimatedFreedBytes: null };
  }
}

async function discoverTaggedCaches(
  artifactsDir: string,
  logContext: Record<string, unknown>
): Promise<TaggedCache[]> {
  const caches: TaggedCache[] = [];
  const pending = [artifactsDir];
  while (pending.length) {
    const path = pending.pop();
    if (path === undefined) break;
    if (!(await isDirectory(path, logContext))) continue;
    if (path !== artifactsDir && (await hasCacheTag(path, logContext))) {
      caches.push(await measureCache(path, logContext));
      continue;
    }
    try {
      for (const entry of await readdir(path, { withFileTypes: true })) {
        if (entry.isDirectory()) pending.push(join(path, entry.name));
      }
    } catch (error) {
      warnFilesystem(error, path, logContext);
    }
  }
  return caches;
}

async function removeCache(
  { path, estimatedFreedBytes }: TaggedCache,
  artifactsDir: string,
  logContext: Record<string, unknown>
): Promise<FailedRemoval[]> {
  try {
    await removeTree(path);
    getLog().info(
      { ...logContext, artifactsDir, path: relative(artifactsDir, path), estimatedFreedBytes },
      'run_scratch.cache_removed'
    );
    return [];
  } catch (error) {
    getLog().warn({ ...logContext, err: error, path }, 'run_scratch.cache_remove_failed');
    return [{ path, error }];
  }
}
