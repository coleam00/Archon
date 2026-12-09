import { readFile } from 'fs/promises';
import { basename, dirname } from 'path';
import type { ProviderRegistry } from '@archon/provider-contract';
import type { WorkflowOrigin } from '../schemas';
import type { WorkflowPack } from '../schemas/pack-settings';
import { BUNDLED_WORKFLOWS } from '../defaults/bundled-defaults';
import { parseWorkflow, type ParseResult } from '../loader';
import { loadPackParseContext } from '../pack-schemas';
import { directoryPackFiles } from '../pack-files';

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
