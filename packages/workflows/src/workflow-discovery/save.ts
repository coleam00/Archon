/**
 * Saving a workflow by name, decided by discovery. `saveDestination` plans where a save of
 * a name into a scope lands from what discovery found; `judgeSave` then runs discovery on a
 * scratch capture of the source with the new text in place, and passes only when that
 * discovery reads the file as the workflow of that name. The writer writes nothing until
 * both have passed, and no rule of discovery is restated here.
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
import type { ProviderRegistry } from '@archon/provider-contract';
import type { WorkflowConfig } from '../deps';
import { discoverWorkflowsWithConfig } from '../workflow-discovery';
import {
  DEFAULT_WORKFLOW_SOURCE_CONFIG,
  scratchCapture,
  workflowSourceConfigFrom,
} from '../workflow-source';
import { readWorkflowOrigin } from './origin';
import { usesPackResources } from './pack-dependency';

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

export type SaveAdmission =
  | { kind: 'admitted'; entry: WorkflowWithSource }
  | { kind: 'refused'; detail: string };

/**
 * Judge a save before anything is written: capture the workflow source as a run start
 * would, with `content` laid in at the destination, run discovery on that capture, and
 * admit the save only when it loads that file as the workflow of `name` in the scope.
 */
export async function judgeSave(input: {
  cwd: string | null;
  loadConfig: (cwd: string) => Promise<WorkflowConfig>;
  providers: ProviderRegistry;
  name: string;
  scope: SaveScope;
  destination: Exclude<SaveDestination, { kind: 'refused' }>;
  content: string;
}): Promise<SaveAdmission> {
  const { cwd, loadConfig, providers, name, scope } = input;
  const sourceConfig =
    cwd === null ? DEFAULT_WORKFLOW_SOURCE_CONFIG : workflowSourceConfigFrom(await loadConfig(cwd));
  const scratch = await scratchCapture({
    sourceRoot: cwd,
    sourceConfig,
    file: { scope: scope.source, path: input.destination.path, content: input.content },
  });
  try {
    if (scratch.file === undefined) throw new Error('The capture did not record the saved file');
    const result = await discoverWorkflowsWithConfig(cwd, loadConfig, providers, scratch.roots);
    return admitSave(result, name, scope, scratch.file);
  } finally {
    await scratch.dispose();
  }
}

/**
 * Whether discovery of a capture holding the saved file at `file` reads that file as the
 * workflow of `name` in the scope. A refusal carries discovery's own error for the file or
 * the name, or names the file of the scope that holds the same file name.
 */
function admitSave(
  result: WorkflowLoadResult,
  name: string,
  scope: SaveScope,
  file: string
): SaveAdmission {
  const found = workflowByName(result, name);
  if (found.kind === 'workflow') {
    const origin = found.entry.origin;
    if (
      found.entry.source === scope.source &&
      origin?.kind === 'file' &&
      resolve(origin.path) === resolve(file)
    ) {
      return { kind: 'admitted', entry: found.entry };
    }
  }
  const filename = basename(file);
  const error =
    result.errors.find(candidate => candidate.filename === filename) ??
    (found.kind === 'invalid' ? found.error : undefined);
  if (error !== undefined) return { kind: 'refused', detail: error.error };
  // Discovery keys a scope by bare file name, so another file of that name can win it.
  const holder = result.workflows.find(
    entry =>
      entry.source === scope.source &&
      entry.origin?.kind === 'file' &&
      resolve(entry.origin.path) !== resolve(file) &&
      basename(entry.origin.relativePath) === filename
  );
  return {
    kind: 'refused',
    detail:
      holder?.origin !== undefined
        ? `'${holder.origin.relativePath}' holds the file name '${filename}' in the ${scope.source} scope, so the saved file would not load as the workflow '${name}'.`
        : `The saved file would not load as the workflow '${name}' of the ${scope.source} scope.`,
  };
}
