import { readFile } from 'fs/promises';
import { basename, dirname } from 'path';
import type { ProviderRegistry } from '@archon/provider-contract';
import type { WorkflowOrigin, WorkflowWithSource } from '../schemas';
import { BUNDLED_WORKFLOWS } from '../defaults/bundled-defaults';
import { parseWorkflow, type ParseResult } from '../loader';
import { parsePackWorkflowText } from './load-dir';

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
 * Parse `content` as the new text of the project or home workflow file discovery read
 * `entry` from, by the rule discovery parses that file with: alone, or with its pack's
 * settings and named schemas. Shipped and installed workflows are never saved, so they are
 * never parsed here.
 */
export function parseAsDiscovered(
  entry: WorkflowWithSource,
  content: string,
  providers: ProviderRegistry,
  /** The env names discovery parsed with (`liveConfiguredEnvNames`). */
  configuredEnvNames: ReadonlySet<string>
): Promise<ParseResult> | ParseResult {
  const { origin, workflow, source } = entry;
  if ((source !== 'project' && source !== 'global') || origin?.kind !== 'file') {
    throw new Error(`Workflow '${workflow.name}' is not a project or home workflow file`);
  }
  const filename = basename(origin.relativePath);
  const pack = workflow.pack;
  if (pack === undefined) return parseWorkflow(content, filename, providers, configuredEnvNames);
  // A packaged file is `<pack>/<workflow>/<file>`, so its pack is two folders up. A scope
  // pack is loaded under its key, which also labels it.
  return parsePackWorkflowText(
    {
      providers,
      configuredEnvNames,
      pack: pack.key,
      source,
      label: pack.key,
      ...(pack.published ? { published: pack.published } : {}),
    },
    dirname(dirname(origin.path)),
    filename,
    content
  );
}
