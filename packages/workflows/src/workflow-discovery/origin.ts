import { readFile } from 'fs/promises';
import { basename, dirname } from 'path';
import type { ProviderRegistry } from '@archon/provider-contract';
import type { ResolvedWorkflow, WorkflowOrigin } from '../schemas';
import type { WorkflowPack } from '../schemas/pack-settings';
import { BUNDLED_WORKFLOWS } from '../defaults/bundled-defaults';
import { parseWorkflow, type ParseResult } from '../loader';
import { loadPackParseContext } from '../pack-schemas';
import { directoryPackFiles } from '../pack-files';
import { namesPackagedResource } from '../packaged-workflow';
import { packSettingReads } from '../exec-input-validation';
import { findPackDirReference } from './load-dir';

/**
 * The raw text of the place discovery read a workflow from, as stored rather than
 * re-serialized, so a writer can compare bytes and keep comments.
 */
export async function readWorkflowOrigin(origin: WorkflowOrigin): Promise<string> {
  if (origin.kind === 'file') return readFile(origin.path, 'utf-8');
  const content = BUNDLED_WORKFLOWS[origin.key];
  if (content === undefined) {
    throw new Error(`Bundled workflow "${origin.key}" is not embedded in this build.`);
  }
  return content;
}

/**
 * Parse `content` as the new text of a workflow file discovery read, the way discovery
 * parses that file: a packaged workflow (`pack`, from the discovered workflow) with its
 * pack's settings and named schemas, any other workflow alone. A writer checks a save with
 * it, so the save is judged by the rules discovery reads the file back with.
 */
export async function parseAsDiscovered(
  origin: Extract<WorkflowOrigin, { kind: 'file' }>,
  pack: WorkflowPack | undefined,
  content: string,
  providers: ProviderRegistry
): Promise<ParseResult> {
  const filename = basename(origin.path);
  if (pack === undefined) return parseWorkflow(content, filename, providers);
  // A packaged workflow's file is `<pack>/<workflow>/<file>`, so its pack is two folders up.
  const { context } = await loadPackParseContext(
    directoryPackFiles(dirname(dirname(origin.path))),
    pack,
    pack.key
  );
  return parseWorkflow(content, filename, providers, undefined, context);
}

/**
 * Whether a discovered packaged workflow uses its pack: it names a command or script
 * discovery qualified to the pack, reads `$PACK_DIR`, or reads a setting the pack declares.
 * A copy of such a workflow outside its pack is a different workflow, or one discovery
 * refuses to load; a packaged workflow that uses none of these runs the same anywhere.
 */
export function usesPackResources(workflow: ResolvedWorkflow): boolean {
  const pack = workflow.pack;
  if (pack === undefined) return false;
  if (namesPackagedResource(workflow.nodes)) return true;
  if (findPackDirReference(workflow.nodes) !== undefined) return true;
  // Named scripts and commands are pack-qualified, so no body is left unread here.
  const settings = Object.keys(pack.settings ?? {});
  return packSettingReads(workflow.nodes, settings, new Map(), new Map()).size > 0;
}
