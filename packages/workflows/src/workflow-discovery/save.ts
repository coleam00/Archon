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

type SaveRefusal = { kind: 'refused'; reason: string; detail?: string };

export type SaveVerdict = { kind: 'accepted'; entry: WorkflowWithSource } | SaveRefusal;

/** One discovery read of the disk as it is (`before`) and with the saved file in it (`after`). */
export interface SaveView {
  before: WorkflowLoadResult;
  after: WorkflowLoadResult;
}

/**
 * Whether a save may be written, judged from discovery results only. `target` is the
 * discovery that planned the save: `after` must load `name` from the destination file in
 * the target scope. `project` is the requesting project's discovery, when that is not the
 * target's (a home save is planned with no project): `after` must still list `name`, from
 * the saved file or from a project workflow that overrides it by name, so the project's
 * GET and list find it. In each view, every other workflow `before` lists must still be
 * listed, so a save never makes the saved workflow or another one vanish.
 */
export function saveVerdict(
  target: SaveView,
  name: string,
  scope: SaveScope,
  destination: { path: string; relativePath: string },
  project?: SaveView
): SaveVerdict {
  const found = workflowByName(target.after, name);
  if (found.kind === 'invalid') {
    return { kind: 'refused', reason: 'Workflow definition is invalid', detail: found.error.error };
  }
  const path = resolve(destination.path);
  const loadsFrom = (entry: WorkflowWithSource): boolean =>
    entry.source === scope.source && entry.origin?.kind === 'file' && entry.origin.path === path;
  if (found.kind === 'missing' || !loadsFrom(found.entry)) {
    const reason = notLoadedReason(target.after, found, name, destination, loadsFrom);
    return { kind: 'refused', reason };
  }
  const refused = stopsLoading(target, name) ?? (project && unlistedInProject(project, name));
  return refused ?? { kind: 'accepted', entry: found.entry };
}

/** The refusal when the project would not list `name` after the save, or lose another workflow. */
function unlistedInProject(project: SaveView, name: string): SaveRefusal | undefined {
  const found = workflowByName(project.after, name);
  if (found.kind !== 'workflow') {
    return {
      kind: 'refused',
      reason: `Workflow not saved: the project would not list '${name}'`,
      ...(found.kind === 'invalid' ? { detail: found.error.error } : {}),
    };
  }
  return stopsLoading(project, name);
}

/** The refusal when a workflow `before` lists, other than `name`, is no longer listed `after`. */
function stopsLoading({ before, after }: SaveView, name: string): SaveRefusal | undefined {
  const listed = new Set(after.workflows.map(entry => entry.workflow.name));
  const lost = before.workflows.find(
    ({ workflow }) => workflow.name !== name && !listed.has(workflow.name)
  );
  if (lost === undefined) return undefined;
  const error = findWorkflowLoadError(after.errors, lost.workflow.name);
  return {
    kind: 'refused',
    reason: `Saving '${name}' would stop '${lost.workflow.name}' from loading`,
    ...(error ? { detail: error.error } : {}),
  };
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
