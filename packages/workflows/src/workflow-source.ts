/**
 * Run-owned capture of a workflow's executable SOURCE.
 *
 * Archon has always had two different directories hiding behind one `cwd`:
 *
 *   - the **source** a workflow, its commands, and its scripts are READ from, and
 *   - the **target** workspace the run ACTS on (provider turns, bash, git, output).
 *
 * Discovery reads the source; everything downstream re-derived it from the target's
 * `cwd`, so a workflow authored in checkout A but executed against worktree B looked
 * for `B/.archon/...` and found nothing. That gap was papered over by copying the
 * whole `.archon` tree into B, which dirtied B's git status, fed B's validators
 * foreign packages, and (because the copy is not scope-aware) carried `.archon/.env`
 * and megabytes of `state/` along with it.
 *
 * This module replaces that copy with a capture the RUN owns: the source directories
 * are frozen once, before the workflow is even selected, and every later lookup
 * resolves against the capture instead of the target. Two consequences matter:
 *
 *   - **The target stays clean.** Nothing is written into B at all.
 *   - **The run stops moving under itself.** Editing or deleting A mid-run cannot
 *     change the graph a paused run resumes into.
 *
 * The capture is the SOLE executable source for its run, not a convenience copy. That
 * is why a capture that cannot be taken, recorded, or verified fails the run instead of
 * degrading to live source: a silent fallback would reintroduce exactly the drift the
 * capture exists to remove. The one exception is a run created before captures existed,
 * which has no record to honor and resumes the way it always did, with a warning.
 *
 * SCOPE: every source scope a static `include:` can reach is captured — project, global
 * (`~/.archon/`), and, in source builds, the on-disk bundled defaults. Freezing only the
 * project scope would leave a hole: a project workflow that includes a global one would
 * still change shape across a resume. Bundled content is selected by the same inventory
 * in source and binary builds, then written into the run's capture so an engine upgrade
 * cannot replace its executable source. Installed workflow packs are copied too, each at
 * the revision its receipt records, so `archon plugin update` or `remove` affects only
 * runs that start afterwards.
 *
 * Runtime `workflow:` children are deliberately NOT part of the closure. A child is not a
 * run until it starts and freezes its own source — see {@link resolveChildDiscoveryRoot}.
 * The exception is installed packs: a child copies them from its parent's capture, so a
 * pack's children run at the revision its parent started with. A parent whose definitions
 * came from the base branch with the checkout's uncommitted changes on top (a composition
 * that no longer exists once it is captured) gives its child its whole project scope too.
 *
 * This module is the public entry. The concerns live in `workflow-source/`: the roots
 * lookups resolve under (`roots.ts`), installed-pack listing (`installed-packs.ts`), taking
 * a capture (`capture.ts`, walking trees with `tree.ts` and writing the build's bundled
 * bytes with `bundled-scope.ts`), the manifest and digest (`manifest.ts`), loading and
 * verifying a capture (`load.ts`), which home a run's capture is in (`whereabouts.ts`), the shared store a run's capture is published into
 * (`store.ts`), and the read-failure types (`integrity.ts`).
 */
export { workflowSourceConfigSchema, type WorkflowSourceConfig } from './schemas/workflow-run';
export {
  capturedSourceRoots,
  DEFAULT_WORKFLOW_SOURCE_CONFIG,
  liveSourceRoots,
  workflowSourceConfigForRoots,
  workflowSourceConfigFrom,
  type ConfigWithSourceSettings,
  type InstalledPacksRoot,
  type LiveWorkflowSourceRoots,
  type WorkflowSourceAnchor,
  type WorkflowSourceRoots,
} from './workflow-source/roots';
export {
  capturedPackRecord,
  installedPackKey,
  installedWorkflowName,
  isPublishedAs,
  listInstalledPacks,
  looseFilesOfPack,
  packDirectory,
  packagedWorkflowDirectory,
  splitInstalledPackKey,
  type InstalledPack,
} from './workflow-source/installed-packs';
export {
  assertCapturedFilesPresent,
  assertCapturedWorkflowLoads,
  CapturedWorkflowLoadError,
  capturedSourceReadGuard,
  isSourceReadFailure,
  isSystemError,
  WorkflowSourceGoneError,
  WorkflowSourceIntegrityError,
  WorkflowSourceUnavailableError,
} from './workflow-source/integrity';
export {
  readManifest,
  type WorkflowSourceCapture,
  type WorkflowSourceManifest,
} from './workflow-source/manifest';
export {
  AmbiguousSourcePackError,
  InvalidSourcePackError,
  explicitSourceRoots,
  loadablePackFolder,
  readWorkflowPackManifest,
  sourcePackFolder,
  type SourcePackFolder,
} from './workflow-source/source-pack';
export { PACK_SETTINGS_DIR } from './pack-key';
export { captureWorkflowSource } from './workflow-source/capture';
export {
  assertWithdrawable,
  publishCapture,
  unreferencedEntries,
  withdrawUnreferencedEntries,
} from './workflow-source/store';
export { PROJECT_CONFIG_FILE, projectDefinitionPaths } from './workflow-source/tree';
export {
  changedPaths,
  commitView,
  DefinitionViewError,
  sameEntry,
  worktreeView,
  writeEntry,
  writeView,
  type DefinitionView,
  type ViewEntry,
} from './workflow-source/definition-views';
export {
  assertWorkflowSourceIntegrity,
  baseRefName,
  frozenPackSettingsSource,
  loadWorkflowSource,
  preparedPackSettings,
  preparedSourceConfigRoot,
  recordedPackSettings,
  resolveChildBaseDefinitions,
  resolveChildDiscoveryRoot,
  resolveChildInstalledPacks,
  runPackSettings,
  runProjectConfigRoot,
  resolveRecordedRunSource,
  resolveRunSourceCapture,
  RunFilesRetiredError,
  type FrozenPackSettings,
} from './workflow-source/load';
export {
  locateRunSource,
  sourceCanReturn,
  type RunSourceWhereabouts,
} from './workflow-source/whereabouts';
