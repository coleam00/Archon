import { tellOperator } from '@archon/paths/operator-warning';
import * as archonPaths from '@archon/paths';
import { createLogger } from '@archon/paths';
import { mkdir } from 'fs/promises';
import type { IWorkflowPlatform, WorkflowDeps } from './deps';
import type { ExecuteWorkflowOptions } from './executor';
import { sendCriticalMessage } from './platform-messages';
import { type RunPhase } from './executor-shared';
import {
  type AuthoredNode,
  CONTINUATION_MODES,
  continuationInheritsEstate,
  RUN_METADATA_KEYS,
  persistScopeKey,
  readContinuationMode,
  readIdentityUnresolved,
  runMayPersistSessions,
  type ResolvedWorkflow,
  type WorkflowRun,
} from './schemas';
import { maybeWarnLegacyCwdStoragePath } from './state-migration';
import { requireTerminalStatusWrite } from './terminal-status-write';
import { runFilesRetiredMessage } from './schemas/workflow-run';

let cachedLog: ReturnType<typeof createLogger> | undefined;
function getLog(): ReturnType<typeof createLogger> {
  if (!cachedLog) cachedLog = createLogger('workflow.executor');
  return cachedLog;
}

/**
 * Whether the run's codebase is a folder project (no Archon-managed git). Folder projects run
 * in place and leave git to the user and agent, even when the directory has git.
 * Skip git base-branch inference for these projects. `$BASE_BRANCH` keeps its
 * referenced-but-unresolvable failure semantics (empty string when skipped).
 *
 * Contract: NEVER THROWS. A lookup failure returns `false` so the normal
 * auto-detection path still runs, preserving prior behavior on any DB hiccup.
 */
export async function isFolderCodebase(
  deps: WorkflowDeps,
  codebaseId: string | undefined
): Promise<boolean> {
  if (!codebaseId) return false;
  try {
    const codebase = await deps.store.getCodebase(codebaseId);
    return codebase?.kind === 'folder';
  } catch (err) {
    getLog().warn({ err: err as Error, codebaseId }, 'workflow.folder_kind_resolve_failed');
    tellOperator(
      `Whether project ${codebaseId} is a folder could not be read, so it is taken as a repository: ${(err as Error).message}`
    );
    return false;
  }
}

/** The run-scoped output directories plus the project root they hang off. */
export interface ResolvedProjectPaths {
  artifactsDir: string;
  /** Where this run's frozen workflow source lives — beside `artifactsDir`, never inside it. */
  workflowSourceDir: string;
  logDir: string;
  artifactsRoot: string;
  /** `$STATE_DIR` — per-PROJECT cross-run state, shared by every workflow. */
  stateDir: string;
  /** The project root persisted to `workflow_runs.output_root`. */
  outputRoot: string;
  /**
   * True when `getCodebase` threw on BOTH retry attempts and the run fell through to
   * the cwd fallback (`project_paths_resolve_failed_using_fallback` ERROR, #2304). The
   * persistence block must NOT write `output_root` for these runs; it stamps
   * `metadata.identity_unresolved` instead — see `persistRunOutputRoot`.
   *
   * A codebase row that yields no owner/repo or `_local` identity is NOT faulted: the
   * run still gets external storage keyed on cwd (`codebase_project_identity_unresolved`
   * WARN), and that root may be persisted. Treating it as faulted is a correctness bug.
   *
   * False on the persisted-`output_root` short-circuit branch (a resume reading an
   * existing root re-derives nothing and there is nothing to flag).
   */
  identityFaulted: boolean;
}

/**
 * Resolve the output directories for a workflow run.
 *
 * Resolution order:
 *  1. A persisted `output_root` (from the run row) wins outright — a run that
 *     already recorded where its output lives must never re-derive it, or a
 *     renamed codebase (#1192) would orphan its artifacts mid-run.
 *  2. Otherwise look the codebase up (retrying once on failure) and delegate to
 *     the shared identity→paths resolver in `@archon/paths`, which handles repo,
 *     `_local`, and folder projects.
 *  3. With no codebase (or a lookup failure, or an unresolvable identity) the
 *     run falls back to the `@cwd/<basename>-<digest>` pseudo-project — still UNDER
 *     `ARCHON_HOME`. This used to write into `<cwd>/.archon/`, i.e. the user's
 *     repository; relocating it is the breaking change accepted in #2200 so
 *     that every run's output survives worktree teardown and is retrievable.
 *
 * `artifactsRoot` is the parent of the `runs/` layout (`.../artifacts`) — the base
 * that run-scoped (`runs/<id>/`) and scope-scoped (`scopes/<workflow>/<scope>/`,
 * #1846) storage both hang off, whichever branch resolved it.
 *
 * Exported for unit testing of the kind-based branch selection.
 */
export async function resolveProjectPaths(
  deps: { store: Pick<WorkflowDeps['store'], 'getCodebase'> },
  cwd: string,
  workflowRunId: string,
  codebaseId?: string,
  opts?: { persistedOutputRoot?: string | null }
): Promise<ResolvedProjectPaths> {
  if (opts?.persistedOutputRoot) {
    // The engine only ever persists an in-tree root, so an out-of-tree value is
    // corruption or a hand edit. Acting on it would let a relative or
    // whitespace root scatter this run's artifacts AND its shared state under
    // whatever the server's cwd happens to be. Ignore it and re-derive: the run
    // still lands somewhere correct, and the write-once guard means we never
    // overwrite the bad value silently. Readers apply the same boundary.
    if (archonPaths.isInsideArchonHome(opts.persistedOutputRoot)) {
      return composeRunPaths(
        archonPaths.getStoragePathsForRoot(opts.persistedOutputRoot),
        workflowRunId,
        false
      );
    }
    getLog().error(
      { workflowRunId, persistedOutputRoot: opts.persistedOutputRoot },
      'workflow.output_root_outside_archon_home'
    );
    tellOperator(
      `The recorded output folder of run ${workflowRunId} is outside Archon's home and is not used: ${opts.persistedOutputRoot}`
    );
  }

  const identity = codebaseId
    ? await lookupProjectIdentity(deps.store, cwd, codebaseId)
    : { key: undefined, identityFaulted: false };
  const key = identity.key ?? archonPaths.resolveProjectStorageKey(null, cwd);
  const storage = archonPaths.getProjectStoragePaths(key);
  if (key.kind === 'cwd') await maybeWarnLegacyCwdStoragePath(key.cwd, storage.root);
  return composeRunPaths(storage, workflowRunId, identity.identityFaulted);
}

async function lookupProjectIdentity(
  store: Pick<WorkflowDeps['store'], 'getCodebase'>,
  cwd: string,
  codebaseId: string
) {
  let key: archonPaths.ProjectStorageKey | undefined;
  let identityFaulted = false;
  // A registry outage must not kill a run, but its fallback must not become the
  // persisted output_root. The faulted identity tells persistRunOutputRoot to leave
  // that pointer unset and flag metadata.identity_unresolved instead (#2304).
  // Retry immediately: PostgreSQL can draw a fresh pooled connection; SQLite
  // already waits out busy locks in its adapter.
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const codebase = await store.getCodebase(codebaseId);
      if (codebase) {
        key = archonPaths.resolveProjectStorageKey(codebase, cwd);
        if (key.kind === 'cwd') {
          // An existing row without a project identity is unregistered, not faulted;
          // unlike a failed lookup, its cwd fallback may be persisted.
          getLog().warn(
            { codebaseName: codebase.name, cwd: codebase.default_cwd },
            'codebase_project_identity_unresolved'
          );
          tellOperator(
            `Project '${codebase.name}' has no readable identity, so its output is kept by its directory ${codebase.default_cwd}.`
          );
        }
      }
      break;
    } catch (error) {
      if (attempt === 0) {
        getLog().warn(
          { err: error as Error, codebaseId, cwd },
          'workflow.project_paths_lookup_retrying'
        );
        continue;
      }
      identityFaulted = true;
      getLog().error(
        { err: error as Error, codebaseId, cwd },
        'project_paths_resolve_failed_using_fallback'
      );
      tellOperator(
        `Project ${codebaseId} could not be read, so its output is kept by its directory ${cwd}: ${(error as Error).message}`
      );
    }
  }
  return { key, identityFaulted };
}

/** Project-level roots → the run-scoped view the executor threads downstream. */
function composeRunPaths(
  storage: archonPaths.ProjectStoragePaths,
  workflowRunId: string,
  identityFaulted: boolean
): ResolvedProjectPaths {
  return {
    artifactsDir: archonPaths.getRunArtifactsDirForRoot(storage.root, workflowRunId),
    workflowSourceDir: archonPaths.getRunWorkflowSourceDirForRoot(storage.root, workflowRunId),
    logDir: storage.logsDir,
    artifactsRoot: storage.artifactsRoot,
    stateDir: storage.stateRoot,
    outputRoot: storage.root,
    identityFaulted,
  };
}

/**
 * Resolve the stable cross-invocation artifact scope dir for a run (#1846), or
 * undefined when the feature doesn't apply. Applies only when the run may use
 * cross-run session persistence (`runMayPersistSessions`) AND the run has a scope
 * (`persistScopeKey`) — the same opt-in + scope key the session store uses. No persistence → no new dirs,
 * default behavior unchanged.
 */
export function resolveScopeArtifactsDir(
  workflow: {
    name: string;
    nodes: readonly AuthoredNode[];
    persist_sessions?: boolean;
  },
  scopeKey: string | null | undefined,
  artifactsRoot: string
): string | undefined {
  if (!scopeKey) return undefined;
  if (!runMayPersistSessions(workflow)) return undefined;
  return archonPaths.getScopeArtifactsPath(artifactsRoot, workflow.name, scopeKey);
}

export interface PreparedRunPaths {
  artifactsDir: string;
  workflowSourceDir: string;
  logDir: string;
  stateDir: string;
  outputRoot: string;
  scopeArtifactsDir: string | undefined;
}

/**
 * Resolve the run's output directories, record its output root, and create the
 * directories its nodes write to. A directory that cannot be created fails the run.
 */
export async function prepareRunPaths(
  deps: WorkflowDeps,
  platform: IWorkflowPlatform,
  conversationId: string,
  cwd: string,
  workflow: ResolvedWorkflow,
  workflowRun: WorkflowRun,
  codebaseId: string | undefined
): Promise<RunPhase<PreparedRunPaths>> {
  // Resolve external artifact, log, and state directories. A resumed run
  // carries its `output_root` and short-circuits identity resolution entirely.
  const {
    artifactsDir,
    workflowSourceDir,
    logDir,
    artifactsRoot,
    stateDir,
    outputRoot,
    identityFaulted,
  } = await resolveProjectPaths(deps, cwd, workflowRun.id, codebaseId, {
    persistedOutputRoot: workflowRun.output_root,
  });

  await persistRunOutputRoot(deps, workflowRun, outputRoot, identityFaulted);

  // Stable cross-invocation artifact scope (#1846): only for persist_session
  // workflows, keyed like the session store. Undefined otherwise — zero new dirs.
  const scopeArtifactsDir = resolveScopeArtifactsDir(
    workflow,
    persistScopeKey(workflowRun),
    artifactsRoot
  );

  // Pre-create the artifacts directory so commands can write to it immediately
  // (and the durable scope dir, when the workflow opted into one — same disk,
  // same failure mode, same fatal treatment). `stateDir` is pre-created here
  // too so `$STATE_DIR` is usable from the first node without an mkdir, and an
  // unwritable state dir fails the run rather than silently degrading.
  try {
    await mkdir(artifactsDir, { recursive: true });
    await mkdir(stateDir, { recursive: true });
    if (scopeArtifactsDir) await mkdir(scopeArtifactsDir, { recursive: true });
  } catch (error) {
    const err = error as NodeJS.ErrnoException;
    getLog().error(
      { err, artifactsDir, stateDir, workflowRunId: workflowRun.id },
      'workflow.artifacts_dir_create_failed'
    );
    await sendCriticalMessage(
      platform,
      conversationId,
      `❌ **Workflow failed**: Could not create artifacts directory \`${artifactsDir}\`: ${err.message}`
    );
    await requireTerminalStatusWrite(
      deps.store.failWorkflowRun(
        workflowRun.id,
        `Artifacts directory creation failed: ${err.message}`
      ),
      { workflowRunId: workflowRun.id, site: 'workflow.artifacts_dir_fail_db_record_failed' }
    );
    return {
      stopped: true,
      result: {
        success: false,
        workflowRunId: workflowRun.id,
        error: `Artifacts directory creation failed: ${err.message}`,
      },
    };
  }
  getLog().debug({ artifactsDir, logDir, stateDir, outputRoot }, 'workflow_paths_resolved');

  return {
    stopped: false,
    value: {
      artifactsDir,
      workflowSourceDir,
      logDir,
      stateDir,
      outputRoot,
      scopeArtifactsDir,
    },
  };
}

/**
 * Record the resolved root ONCE, so every later reader (artifact routes, CLI)
 * addresses this run's output by a durable pointer instead of re-deriving it
 * from a codebase name that may since have been renamed (#1192). Never
 * overwritten — a resumed run already has one, and the store additionally
 * enforces write-once via COALESCE.
 *
 * Faulted-identity exception (#2304): when `resolveProjectPaths` returned the
 * cwd fallback BECAUSE both `getCodebase` attempts threw (not because a registered
 * codebase simply lacked an owner/repo or `_local` identity), the cwd location is
 * fault-shaped — persisting it here would pin this run's `output_root` AND
 * `$STATE_DIR` to that empty, fault-derived tree for the run's whole life. We
 * instead leave `output_root` NULL and stamp `metadata.identity_unresolved = true`,
 * so:
 *   • a later resume re-derives once the registry is healthy and the
 *     `!workflowRun.output_root` guard writes the now-correct root;
 *   • anyone reading the row can tell "unregistered" apart from "we could not
 *     tell";
 *   • the write-once invariant is preserved everywhere else (a row with a
 *     resolved or unregistered identity is still protected across a #1192
 *     rename — only the empty faulted shape is scoped differently).
 *
 * A failure to persist here is NOT retried: the guard is `if (!output_root)`, so
 * this run keeps a NULL pointer for its whole lifetime and permanently stays on
 * the re-derive path — the exact orphaning #1192 makes possible. That does not
 * justify failing an otherwise healthy run (re-derivation works today), but it
 * is a durable per-run degradation, so the healed-arm persist failure
 * (`workflow.output_root_persist_failed`) logs at ERROR rather than WARN. The
 * faulted arm's two logs stay at WARN by design: the underlying fault was
 * already logged at ERROR inside `resolveProjectPaths`, so these only report a
 * secondary bookkeeping failure (stamping the flag, noting the skipped persist),
 * not the fault itself.
 */
async function persistRunOutputRoot(
  deps: WorkflowDeps,
  workflowRun: WorkflowRun,
  outputRoot: string,
  identityFaulted: boolean
): Promise<void> {
  if (workflowRun.output_root) return;
  if (identityFaulted) {
    workflowRun.metadata = {
      ...workflowRun.metadata,
      [RUN_METADATA_KEYS.identityUnresolved]: true,
    };
    try {
      await deps.store.updateWorkflowRun(workflowRun.id, {
        metadata: { [RUN_METADATA_KEYS.identityUnresolved]: true },
      });
    } catch (err) {
      getLog().warn(
        { err: err as Error, workflowRunId: workflowRun.id },
        'workflow.identity_unresolved_flag_persist_failed'
      );
    }
    getLog().warn(
      { workflowRunId: workflowRun.id, outputRoot },
      'workflow.output_root_not_persisted_identity_faulted'
    );
  } else {
    const updates: Parameters<typeof deps.store.updateWorkflowRun>[1] = {
      output_root: outputRoot,
    };
    // The faulted arm stamped `identity_unresolved = true`; this is the heal
    // half of the same write — once a later resume's identity lookup succeeds,
    // a row that has healed must stop reading as faulted. The `false` rides the
    // same atomic metadata merge as the faulted arm's `true`.
    if (readIdentityUnresolved(workflowRun.metadata) === true) {
      updates.metadata = { [RUN_METADATA_KEYS.identityUnresolved]: false };
    }
    await deps.store
      .updateWorkflowRun(workflowRun.id, updates)
      .then(() => {
        // Keep the in-memory row in step with the write, exactly as the faulted arm
        // does for `identity_unresolved`. Every in-run reader of `output_root` — the
        // artifact-pointer gate (#2453) is the first — would otherwise see NULL on the
        // very run that just recorded its own location, and only agree with the
        // database after a resume reloaded the row.
        workflowRun.output_root = outputRoot;
      })
      .catch((err: Error) => {
        getLog().error(
          { err, workflowRunId: workflowRun.id, outputRoot },
          'workflow.output_root_persist_failed'
        );
      });
  }
}

/**
 * Between-run continuation (#2747): resolve $ADOPTED_RUN_DIR through the
 * adopted run's persisted `output_root` (rename-safe per #2200) and announce
 * the continuation on THIS run's own event log so the chain renders without a
 * column join. Read-only by contract — this run writes to its own artifacts;
 * stores are never merged, so evidence stays attributable per run.
 * Resolution also runs on resume: a resumed run carries no caller-supplied id,
 * but its row still records the continuation, and every remaining node may
 * reference $ADOPTED_RUN_DIR (only for adoption; supersession has no estate).
 * Only the announcement event stays creation-only — it was written once when
 * the continuation was made.
 */
/** The storage root of the run a continuation adopts; throws why it cannot be adopted. */
async function adoptedRunRoot(deps: WorkflowDeps, id: string): Promise<string> {
  const refuse = (why: string): Error => new Error(`Cannot adopt run '${id}': ${why}`);
  const adopted = await deps.store.getWorkflowRun(id);
  // Its artifacts are what `$ADOPTED_RUN_DIR` would point at; retention removed them.
  const retired = adopted ? runFilesRetiredMessage(adopted) : undefined;
  if (retired) throw refuse(retired);
  // Deliberately precedes the resolver below: a missing persisted root is
  // corruption, not relocation, so adoption refuses rather than re-deriving
  // from a codebase row the way the display-only CLI/server readers would.
  if (!adopted?.output_root)
    throw refuse('it has no persisted output root, so its artifact directory cannot be addressed.');
  // #3097 — route the adopted run's persisted output_root through the
  // shared resolver so the same ARCHON_HOME containment check every other
  // persisted-root reader (CLI leave-behind, server artifact route) already
  // applies here. An out-of-tree value is refused unless the adopted run's
  // codebase row can re-derive a root under the current ARCHON_HOME.
  const codebase = adopted.codebase_id ? await deps.store.getCodebase(adopted.codebase_id) : null;
  const root = archonPaths.resolveRunStorageRoot(adopted, codebase);
  if (!root)
    throw refuse(
      'its persisted output root is outside ARCHON_HOME and cannot be re-derived, so its artifact directory cannot be addressed.'
    );
  return root;
}

export async function resolveAdoptedRunDir(
  deps: WorkflowDeps,
  workflowRun: WorkflowRun,
  {
    adoptedFromRunId,
    continuationMode,
    preCreatedRun,
  }: Pick<ExecuteWorkflowOptions, 'adoptedFromRunId' | 'continuationMode' | 'preCreatedRun'>,
  isContinuation: boolean
): Promise<string | undefined> {
  let effectiveAdoptedFromRunId = workflowRun.adopted_from_run_id;
  let effectiveContinuationMode =
    readContinuationMode(workflowRun.metadata) ?? CONTINUATION_MODES.adopt;
  if (!preCreatedRun) {
    effectiveAdoptedFromRunId = adoptedFromRunId ?? effectiveAdoptedFromRunId;
    effectiveContinuationMode = continuationMode ?? effectiveContinuationMode;
  }
  if (!effectiveAdoptedFromRunId) return undefined;
  let adoptedRunDir: string | undefined;
  // Supersession is metadata-only (#3064): no estate, so skip the output_root
  // gate and the $ADOPTED_RUN_DIR resolution that only adoption needs.
  if (continuationInheritsEstate(effectiveContinuationMode)) {
    const adoptedRoot = await adoptedRunRoot(deps, effectiveAdoptedFromRunId);
    adoptedRunDir = archonPaths.getRunArtifactsDirForRoot(adoptedRoot, effectiveAdoptedFromRunId);
  }
  if (!isContinuation) {
    try {
      await deps.store.createWorkflowEvent({
        workflow_run_id: workflowRun.id,
        event_type: 'workflow.run_adopted',
        data: {
          adopted_from_run_id: effectiveAdoptedFromRunId,
          mode: effectiveContinuationMode,
        },
      });
    } catch (err) {
      getLog().warn(
        { err: err as Error, workflowRunId: workflowRun.id, adoptedFromRunId },
        'workflow.run_adopted_event_persist_failed'
      );
    }
  }
  return adoptedRunDir;
}
