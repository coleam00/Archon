/**
 * Acting on a workflow by name, decided by discovery. `workflowByName` reads one discovery
 * result for the file, load error or nothing a name resolves to, and `saveDestination`
 * plans where a save of a name into a scope lands from it. A save is then judged by
 * discovery itself: the caller discovers again over `proposedFiles`, the disk with the new
 * file in it, and `saveVerdict` compares that result with the one before. Nothing here
 * knows how discovery lays workflows out.
 */
import { basename, join, resolve } from 'path';
import * as archonPaths from '@archon/paths';
import type {
  WorkflowLoadError,
  WorkflowLoadResult,
  WorkflowOrigin,
  WorkflowWithSource,
} from '../schemas';
import { findWorkflowLoadError } from '../schemas/workflow';
import { resolveWorkflowName } from '../router';
import { liveFiles, withFile, type WorkflowFiles } from './files';
import { readWorkflowOrigin } from './origin';
import { usesPackResources } from './pack-dependency';

export type { WorkflowFiles } from './files';

/** What discovery holds for a name: its workflow, its load error, or nothing. */
export type WorkflowByName =
  | { kind: 'workflow'; entry: WorkflowWithSource }
  | { kind: 'invalid'; error: WorkflowLoadError }
  | { kind: 'missing' };

export function workflowByName(result: WorkflowLoadResult, name: string): WorkflowByName {
  const hit = resolveWorkflowName(
    name,
    result.workflows.map(entry => entry.workflow)
  );
  const entry = hit && result.workflows.find(candidate => candidate.workflow === hit);
  if (entry) return { kind: 'workflow', entry };
  const error = findWorkflowLoadError(result.errors, name);
  return error ? { kind: 'invalid', error } : { kind: 'missing' };
}

/** Where discovery read `entry`. Discovery sets it on every workflow it loads. */
export function originOf(entry: WorkflowWithSource): WorkflowOrigin {
  if (entry.origin === undefined) {
    throw new Error(`Discovered workflow '${entry.workflow.name}' has no origin`);
  }
  return entry.origin;
}

/**
 * A workflow this Archon build ships, which no save or delete changes. In Archon's own
 * source checkout the project's workflow folder is the bundled root, so discovery lists the
 * shipped packs as `project`; their files are still the build's, not the operator's.
 */
export function isShipped(entry: WorkflowWithSource): boolean {
  if (entry.source === 'bundled') return true;
  const origin = originOf(entry);
  return (
    entry.workflow.pack !== undefined &&
    origin.kind === 'file' &&
    archonPaths.isPathInside(archonPaths.getBundledWorkflowsPath(), origin.path)
  );
}

/** The file a save or delete may change: a workflow discovery found in the scope itself. */
export function scopeFile(
  entry: WorkflowWithSource,
  source: SaveScope['source']
): Extract<WorkflowOrigin, { kind: 'file' }> | undefined {
  if (entry.source !== source) return undefined;
  const origin = originOf(entry);
  // Project and home workflows are always read from a file; only bundled ones are embedded.
  if (origin.kind !== 'file') {
    throw new Error(`Workflow '${entry.workflow.name}' of a user scope has no file`);
  }
  return origin;
}

/** The writable scope a save targets: its source and the folder a new file goes in. */
export interface SaveScope {
  source: 'project' | 'global';
  dir: string;
}

/**
 * Where a save lands. A workflow of the scope is updated in its own file. A name another
 * scope holds gets a file of that workflow's file name, which overrides it: discovery keys
 * every scope by bare file name, and `<name>.yaml` would leave two files declaring the
 * name. A name no scope holds gets `<name>.yaml`.
 */
export type SaveDestination =
  | { kind: 'update'; path: string; relativePath: string; existing: string }
  | { kind: 'create'; path: string; relativePath: string }
  | { kind: 'refused'; status: 400 | 500; reason: string; detail?: string };

export async function saveDestination(
  result: WorkflowLoadResult,
  name: string,
  scope: SaveScope
): Promise<SaveDestination> {
  const found = workflowByName(result, name);
  if (found.kind === 'invalid') {
    return {
      kind: 'refused',
      status: 500,
      reason: 'Failed to save workflow',
      detail: found.error.error,
    };
  }
  if (found.kind === 'missing') {
    const relativePath = `${name}.yaml`;
    return { kind: 'create', path: join(scope.dir, relativePath), relativePath };
  }
  const { entry } = found;
  if (entry.source === scope.source && isShipped(entry)) {
    return {
      kind: 'refused',
      status: 400,
      reason: `Cannot overwrite bundled default workflow: ${name}`,
    };
  }
  const file = scopeFile(entry, scope.source);
  if (file) {
    const existing = await readWorkflowOrigin(file);
    return { kind: 'update', path: file.path, relativePath: file.relativePath, existing };
  }
  if (usesPackResources(entry.workflow)) {
    return {
      kind: 'refused',
      status: 400,
      reason: `Cannot copy packaged workflow '${name}' out of its pack into the ${scope.source} scope: it uses the pack's resources`,
    };
  }
  const relativePath = basename(originOf(entry).relativePath);
  return { kind: 'create', path: join(scope.dir, relativePath), relativePath };
}

/** The disk with `content` written at `path`, for discovering what a save would load. */
export function proposedFiles(path: string, content: string): WorkflowFiles {
  return withFile(liveFiles, path, content);
}

export type SaveVerdict =
  | { kind: 'accepted'; entry: WorkflowWithSource }
  | { kind: 'refused'; reason: string; detail?: string };

/**
 * Whether a save may be written, judged from two discovery results of the same scope:
 * `before`, the disk as it is, and `after`, the disk with the saved file in it
 * (`proposedFiles`). The save is accepted only when `after` loads `name` from the
 * destination file in the target scope, and every other workflow `before` lists is still
 * listed, so a save never makes the saved workflow or another one vanish.
 */
export function saveVerdict(
  before: WorkflowLoadResult,
  after: WorkflowLoadResult,
  name: string,
  scope: SaveScope,
  destination: { path: string; relativePath: string }
): SaveVerdict {
  const found = workflowByName(after, name);
  if (found.kind === 'invalid') {
    return { kind: 'refused', reason: 'Workflow definition is invalid', detail: found.error.error };
  }
  const path = resolve(destination.path);
  const loadsFrom = (entry: WorkflowWithSource): boolean =>
    entry.source === scope.source && entry.origin?.kind === 'file' && entry.origin.path === path;
  if (found.kind === 'missing' || !loadsFrom(found.entry)) {
    return { kind: 'refused', reason: notLoadedReason(after, found, name, destination, loadsFrom) };
  }
  const listed = new Set(after.workflows.map(entry => entry.workflow.name));
  for (const { workflow } of before.workflows) {
    if (workflow.name === name || listed.has(workflow.name)) continue;
    const error = findWorkflowLoadError(after.errors, workflow.name);
    return {
      kind: 'refused',
      reason: `Saving '${name}' would stop '${workflow.name}' from loading`,
      ...(error ? { detail: error.error } : {}),
    };
  }
  return { kind: 'accepted', entry: found.entry };
}

/** Why `after` does not load `name` from the destination: what discovery holds instead. */
function notLoadedReason(
  after: WorkflowLoadResult,
  found: Exclude<WorkflowByName, { kind: 'invalid' }>,
  name: string,
  destination: { relativePath: string },
  loadsFrom: (entry: WorkflowWithSource) => boolean
): string {
  const file = destination.relativePath;
  const loaded = after.workflows.find(loadsFrom);
  if (loaded !== undefined) {
    return `Workflow not saved: ${file} would load as '${loaded.workflow.name}', not '${name}'`;
  }
  if (found.kind === 'workflow') {
    const winner = found.entry.origin?.relativePath ?? found.entry.workflow.name;
    return `Workflow not saved: '${name}' would still load from the ${found.entry.source} file ${winner}, not ${file}`;
  }
  return `Workflow not saved: ${file} would not load as '${name}'`;
}
