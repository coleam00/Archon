import { readFile } from 'fs/promises';
import { basename, dirname } from 'path';
import type { ProviderRegistry } from '@archon/provider-contract';
import type { WorkflowOrigin, WorkflowWithSource } from '../schemas';
import { BUNDLED_WORKFLOWS } from '../defaults/bundled-defaults';
import { parseWorkflow, type ParseResult } from '../loader';
import { loadPackParseContext } from '../pack-schemas';
import { directoryPackFiles } from '../pack-files';
import { parseBundledWorkflow } from './scopes';

export { liveConfiguredEnvNames } from './env-names';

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
 * Parse `content` as the text of the file discovery read `entry` from, by the rule
 * discovery parsed it with: alone, with its bundled pack, or with its scope pack's settings
 * and named schemas. The result is the file's own definition, before include expansion
 * and resource qualification. An installed workflow is never parsed here; its pack owns it.
 */
export async function parseAsDiscovered(
  entry: WorkflowWithSource,
  content: string,
  providers: ProviderRegistry,
  /** The env names discovery parsed with (`liveConfiguredEnvNames`). */
  configuredEnvNames: ReadonlySet<string>
): Promise<ParseResult> {
  const { origin, workflow, source } = entry;
  if (origin === undefined) {
    throw new Error(`Discovered workflow '${workflow.name}' has no origin`);
  }
  const filename = basename(origin.relativePath);
  const pack = workflow.pack;
  if (pack === undefined) return parseWorkflow(content, filename, providers, configuredEnvNames);
  if (source === 'bundled') {
    // Only the pack key decides the parse; the owner's workflow folder qualifies resources.
    return parseBundledWorkflow({ providers, configuredEnvNames }, content, filename, {
      pack: pack.key,
      workflow: pack.workflow,
    });
  }
  if (origin.kind !== 'file') {
    throw new Error(`Packaged workflow '${workflow.name}' of a user scope has no file`);
  }
  // A packaged file is `<pack>/<workflow>/<file>`, and live discovery reads its pack through
  // `packFilesAt`, which is `directoryPackFiles` of that folder.
  const { context } = await loadPackParseContext(
    directoryPackFiles(dirname(dirname(origin.path))),
    {
      key: pack.key,
      source: pack.source,
      ...(pack.published ? { published: pack.published } : {}),
    },
    pack.key
  );
  return parseWorkflow(content, filename, providers, configuredEnvNames, context);
}
