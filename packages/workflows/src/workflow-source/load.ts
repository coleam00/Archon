import { isDeepStrictEqual } from 'node:util';
import { join } from 'path';
import { BUNDLED_VERSION } from '@archon/paths/bundled-build';
import {
  readWorkflowSourceState,
  workflowSourceMetadataSchema,
  WORKFLOW_SOURCE_METADATA_KEY,
  type WorkflowSourceConfig,
} from '../schemas/workflow-run';
import type {
  BaseRunDefinitions,
  RunDefinitions,
  RunPackSettings,
} from '../schemas/run-definitions';
import type { PackSettingsSource } from '../pack-settings';
import { assertRunFilesNotRetired, type WorkflowRun } from '../schemas/workflow-run';
import {
  sourceReadError,
  WorkflowSourceGoneError,
  WorkflowSourceIntegrityError,
} from './integrity';
import {
  digestEntries,
  entryKey,
  foldDigest,
  readManifest,
  type DigestEntry,
  type WorkflowSourceCapture,
} from './manifest';
import { PROJECT_SCOPE_DIR, type InstalledPacksRoot, type WorkflowSourceRoots } from './roots';
import { isDirectory } from './tree';
import { getLog } from './log';
import { assertRecordedEntry } from './store';

/**
 * Load a capture and prove its bytes are the ones that were frozen.
 *
 * Throws {@link WorkflowSourceUnavailableError} for missing or inaccessible source,
 * including the manifest, so an admitted run can resume on a readable host.
 * Throws {@link WorkflowSourceIntegrityError} for a malformed manifest, an unsupported
 * shape, or a digest or resolution-settings mismatch; these invalidate the frozen source.
 * Other I/O errors propagate unchanged.
 */
export async function loadWorkflowSource(
  captureRoot: string,
  /**
   * The digest the RUN recorded, when the caller has it.
   *
   * Without this, verification is circular: the manifest is inside the capture, so
   * replacing the whole directory — files and manifest together — with a different but
   * internally consistent capture passes every check. The run row holds the digest
   * out-of-band, and comparing against it is what closes that.
   */
  expectedDigest?: string,
  /** The source resolution config the RUN recorded, when new enough to have one. */
  expectedConfig?: WorkflowSourceConfig,
  /**
   * The store entry's content key the run recorded, for a capture published to the shared
   * store. The digest covers file bytes; the key also covers the tree shape and permission
   * bits, so a capture whose layout changed is refused like one whose bytes changed.
   */
  expectedKey?: string
): Promise<WorkflowSourceCapture & { verifiedFiles: ReadonlySet<string> }> {
  const manifest = await readManifest(captureRoot);
  if (expectedDigest !== undefined && manifest.digest !== expectedDigest) {
    throw new WorkflowSourceIntegrityError(
      `Workflow source capture at ${captureRoot} is not the one this run recorded ` +
        `(run expects ${expectedDigest.slice(0, 12)}…, capture claims ` +
        `${manifest.digest.slice(0, 12)}…). The capture has been replaced.`,
      captureRoot
    );
  }
  if (
    expectedConfig !== undefined &&
    !isDeepStrictEqual(
      definedSourceConfig(manifest.source_config),
      definedSourceConfig(expectedConfig)
    )
  ) {
    throw new WorkflowSourceIntegrityError(
      `Workflow source capture at ${captureRoot} has different resolution settings than this ` +
        'run recorded. The capture manifest has changed.',
      captureRoot
    );
  }
  let entries: DigestEntry[];
  try {
    entries = await digestEntries(captureRoot);
  } catch (error) {
    throw sourceReadError(captureRoot, error);
  }
  const digest = foldDigest(entries);
  if (digest !== manifest.digest) {
    throw new WorkflowSourceIntegrityError(
      `Workflow source capture at ${captureRoot} does not match its recorded digest ` +
        `(expected ${manifest.digest.slice(0, 12)}…, found ${digest.slice(0, 12)}…). ` +
        'The captured source has changed since the run started.',
      captureRoot
    );
  }
  if (expectedKey !== undefined) {
    let key: string;
    try {
      key = await entryKey(captureRoot, manifest);
    } catch (error) {
      throw sourceReadError(captureRoot, error);
    }
    if (key !== expectedKey) {
      throw new WorkflowSourceIntegrityError(
        `Workflow source capture at ${captureRoot} is not the stored capture this run recorded ` +
          `(run expects entry ${expectedKey.slice(0, 12)}…, found ${key.slice(0, 12)}…). ` +
          'Its files, directories or permissions have changed.',
        captureRoot
      );
    }
  }
  if (manifest.engine_version !== BUNDLED_VERSION) {
    // Recorded, never enforced: the verified captured bytes remain authoritative across
    // an upgrade; the version is provenance for diagnostics, not source identity.
    getLog().warn(
      { captureRoot, capturedBy: manifest.engine_version, runningOn: BUNDLED_VERSION },
      'workflow.source_engine_version_changed'
    );
  }
  return {
    verifiedFiles: new Set(entries.map(entry => join(captureRoot, entry.relPath))),
    origin: manifest.origin,
    manifest,
    anchor: {
      root: captureRoot,
      digest: expectedDigest ?? manifest.digest,
      config: expectedConfig ?? manifest.source_config,
      ...(expectedKey !== undefined ? { key: expectedKey } : {}),
    },
  };
}

function definedSourceConfig(config: WorkflowSourceConfig): Record<string, unknown> {
  return Object.fromEntries(Object.entries(config).filter(([, value]) => value !== undefined));
}

/** Returned paths are files covered by the verified digest; live roots have no inventory. */
export async function assertWorkflowSourceIntegrity(
  roots: WorkflowSourceRoots
): Promise<ReadonlySet<string> | undefined> {
  if (roots.kind === 'live') return;
  const capture = await loadWorkflowSource(
    roots.anchor.root,
    roots.anchor.digest,
    roots.anchor.config,
    roots.anchor.key
  );
  return capture.verifiedFiles;
}

export { RunFilesRetiredError } from '../schemas/workflow-run';

/**
 * {@link resolveRunSourceCapture} for a run read from the store: a run whose files retention
 * removed is refused first, naming retention, so neither a missing capture nor a run with no
 * source record (which would resolve live) is reached. Resume and continuation read through
 * this. The engine's resume and the binding readers keep `resolveRunSourceCapture`: they only
 * see a run that a resume claim admitted, that is just ending, or whose open asks or waits
 * keep its files, none of which retention can have retired.
 */
export async function resolveRecordedRunSource(
  run: Pick<WorkflowRun, 'id' | 'metadata' | 'files_retired_at'>
): Promise<WorkflowSourceCapture | undefined> {
  assertRunFilesNotRetired(run);
  return resolveRunSourceCapture(run.metadata);
}

/**
 * The verified capture a run recorded at start, manifest included.
 *
 * Returns the CAPTURE rather than its path because every caller needs the manifest too —
 * its `source_config` decides how those bytes resolve, and a caller handed only the path
 * rebuilt the roots from defaults, which is how a resume re-discovered a different DAG.
 *
 * Throws {@link WorkflowSourceIntegrityError} when the run HAS a record but the capture
 * cannot be verified. Returns `undefined` only when the run has no record at all — a run
 * created before captures existed, which resumes against live source because its original
 * bytes were never stored and cannot be reconstructed.
 */
export async function resolveRunSourceCapture(
  metadata: Record<string, unknown> | undefined
): Promise<WorkflowSourceCapture | undefined> {
  const state = readWorkflowSourceState(metadata);
  if (state.kind === 'unreadable') {
    // NOT the same as having no record. This run recorded something; we simply cannot
    // read it. Resolving live here would execute source the run never agreed to.
    const recordedPath = workflowSourceMetadataSchema
      .pick({ root: true })
      .safeParse(metadata?.[WORKFLOW_SOURCE_METADATA_KEY]);
    throw new WorkflowSourceIntegrityError(
      `This run's workflow source record cannot be read by this build: ${state.detail}`,
      recordedPath.success ? recordedPath.data.root : undefined
    );
  }
  if (state.kind === 'absent') return undefined;
  // A keyed capture is read from the store entry its key names, through the run's own path
  // (the path a container binds), which must be the run's link to that entry.
  if (state.record.store_key !== undefined)
    await assertRecordedEntry(state.record.root, state.record.store_key);
  const capture = await loadWorkflowSource(
    state.record.root,
    state.record.digest,
    state.record.source_config,
    state.record.store_key
  );
  if (state.record.source_config === undefined) {
    getLog().warn(
      {
        captureRoot: state.record.root,
        warning:
          'This pre-change run did not record source resolution settings outside its capture. ' +
          'The manifest settings are used for this read; a resume pins them on the run row.',
      },
      'workflow.source_config_legacy_manifest_anchor'
    );
  }
  return capture;
}

/**
 * Why a keyed run's stored source is gone, when its store entry or its link to it is missing;
 * undefined otherwise. A resume's admission asks only this, without loading the capture: any
 * other failure (an unreadable record, a replaced link, a changed capture) belongs to the full
 * read every continuing path still does ({@link resolveRunSourceCapture}), which reports it.
 */
export async function recordedSourceGone(
  metadata: Record<string, unknown> | undefined
): Promise<WorkflowSourceGoneError | undefined> {
  const state = readWorkflowSourceState(metadata);
  if (state.kind !== 'recorded' || state.record.store_key === undefined) return undefined;
  try {
    await assertRecordedEntry(state.record.root, state.record.store_key);
    return undefined;
  } catch (error) {
    if (error instanceof WorkflowSourceGoneError) return error;
    return undefined;
  }
}

/**
 * The installed packs a not-yet-started `workflow:` child reads: its parent's verified
 * capture, so the child cannot run a pack at a different revision from its parent after
 * `archon plugin update` or `remove`. Undefined for a parent with no source record,
 * which reads the live installs. Unlike project source (see
 * {@link resolveChildDiscoveryRoot}), there is no mid-run authoring to pick up here: an
 * installed pack changes only through the installer.
 */
export async function resolveChildInstalledPacks(
  metadata: Record<string, unknown> | undefined
): Promise<InstalledPacksRoot | undefined> {
  const capture = await resolveRunSourceCapture(metadata);
  return capture ? { kind: 'captured', captureRoot: capture.anchor.root } : undefined;
}

/**
 * Where a run reads its project `.archon/config.yaml`: the project scope of its capture
 * when its definitions came from the base branch (the capture holds the config the run
 * started with, the operator's uncommitted edits included), else `cwd`.
 */
export function runProjectConfigRoot(
  metadata: Record<string, unknown> | undefined,
  cwd: string
): string {
  const state = readWorkflowSourceState(metadata);
  return state.kind === 'recorded' && state.record.definitions?.from === 'base'
    ? join(state.record.root, PROJECT_SCOPE_DIR)
    : cwd;
}

/**
 * Where a run prepared with these definitions reads its project `.archon/config.yaml`: the
 * capture at `captureRoot` when they came from the base branch, else `cwd`.
 */
export function preparedSourceConfigRoot(
  prepared: { anchor: { root: string }; definitions?: RunDefinitions } | undefined,
  cwd: string
): string {
  return prepared?.definitions?.from === 'base'
    ? join(prepared.anchor.root, PROJECT_SCOPE_DIR)
    : cwd;
}

/** How a base is named in messages: `<remote>/<branch>`, or the local branch alone. */
export function baseRefName(base: { remote?: string; branch: string }): string {
  return base.remote === undefined ? base.branch : `${base.remote}/${base.branch}`;
}

/** A project root holding a run's pack settings, and where they came from. */
export interface FrozenPackSettings {
  root: string;
  record: RunPackSettings;
}

/** Frozen settings as a reader takes them: messages name the side a file is from, never `root`. */
export function frozenPackSettingsSource({ root, record }: FrozenPackSettings): PackSettingsSource {
  return {
    root,
    origin: file =>
      record.local_files.some(local => local.path === file)
        ? `uncommitted in ${record.checkout}`
        : `on ${baseRefName(record)} at ${record.commit.slice(0, 12)}`,
  };
}

/**
 * The pack settings a run's capture holds, or undefined when it recorded none. A
 * `workflow:` child freezes its parent's, so nothing the parent's checkout changed since
 * reaches them.
 */
export function recordedPackSettings(
  metadata: Record<string, unknown> | undefined
): FrozenPackSettings | undefined {
  const state = readWorkflowSourceState(metadata);
  return state.kind === 'recorded'
    ? capturedPackSettings(state.record.root, state.record.pack_settings)
    : undefined;
}

function capturedPackSettings(
  captureRoot: string,
  record: RunPackSettings | undefined
): FrozenPackSettings | undefined {
  return record && { root: join(captureRoot, PROJECT_SCOPE_DIR), record };
}

/**
 * Where a run prepared from `prepared` reads its pack settings: the capture when it holds
 * them, else `cwd`. See {@link runPackSettings}.
 */
export function preparedPackSettings(
  prepared: { anchor: { root: string }; packSettings?: RunPackSettings } | undefined,
  cwd: string
): PackSettingsSource {
  return settingsSource(
    prepared && capturedPackSettings(prepared.anchor.root, prepared.packSettings),
    cwd
  );
}

/** Where a run reads its pack settings: its capture when it recorded them there, else `cwd`. */
export function runPackSettings(
  metadata: Record<string, unknown> | undefined,
  cwd: string
): PackSettingsSource {
  return settingsSource(recordedPackSettings(metadata), cwd);
}

function settingsSource(frozen: FrozenPackSettings | undefined, cwd: string): PackSettingsSource {
  // A run prepared by an older Archon has no record, so it reads its checkout as that version
  // did; it never reads as a run with no settings.
  return frozen === undefined ? { root: cwd } : frozenPackSettingsSource(frozen);
}

/**
 * What a not-yet-started `workflow:` child of a parent with base-branch definitions starts
 * from: the project scope of the parent's verified capture, which the child lays its
 * parent's checkout changes on (`withChildDefinitions`). Undefined for any other parent,
 * whose child captures from the recorded origin ({@link resolveChildDiscoveryRoot}).
 */
export async function resolveChildBaseDefinitions(
  metadata: Record<string, unknown> | undefined
): Promise<
  | {
      projectRoot: string;
      origin: string;
      definitions: BaseRunDefinitions;
      commandFolder: string | undefined;
    }
  | undefined
> {
  const state = readWorkflowSourceState(metadata);
  if (state.kind !== 'recorded' || state.record.definitions?.from !== 'base') return undefined;
  const capture = await resolveRunSourceCapture(metadata);
  if (!capture) return undefined;
  return {
    projectRoot: join(capture.anchor.root, PROJECT_SCOPE_DIR),
    origin: state.record.origin,
    definitions: state.record.definitions,
    commandFolder: capture.anchor.config.command_folder,
  };
}

/**
 * The AUTHORING directory a run was captured from.
 *
 * Deliberately different from {@link resolveRunSourceCapture}, and the difference is the
 * whole contract for sub-runs: a run freezes its own source, but a `workflow:` child that
 * has not started yet is not a run, so it must not be frozen into its parent.
 *
 * Two behaviors depend on reading the live origin here rather than the parent's capture:
 * a parent may author a workflow mid-flight and then execute it as a child, and a failed
 * fan-out child is recovered by fixing the child workflow and resuming the parent, which
 * re-drives that child. Resolving it from the parent's frozen copy would re-drive the OLD
 * broken definition forever, so the fix could never take. The child's own run captures at its own start, which is where its
 * determinism begins.
 *
 * A parent whose definitions came from the base branch has no single live authoring
 * directory: its origin is the operator's checkout, without the base layer. Its child
 * starts from the parent's capture with the parent's execution checkout changes on top
 * ({@link resolveChildBaseDefinitions}).
 *
 * Returns `undefined` only for a historical parent with no source record. Once a parent
 * records an authoring directory, an unreadable record or unavailable directory fails
 * closed so a child cannot silently capture a same-named workflow from the target cwd.
 */
export async function resolveChildDiscoveryRoot(
  metadata: Record<string, unknown> | undefined
): Promise<string | undefined> {
  const state = readWorkflowSourceState(metadata);
  if (state.kind === 'absent') return undefined;
  if (state.kind === 'unreadable') {
    throw new WorkflowSourceIntegrityError(
      `This run's workflow source record cannot be read by this build: ${state.detail}`
    );
  }
  if (!(await isDirectory(state.record.origin))) {
    throw new WorkflowSourceIntegrityError(
      `This run's recorded authoring source is unavailable at ${state.record.origin}. ` +
        'A child workflow cannot start from a different checkout.'
    );
  }
  return state.record.origin;
}
