import { readFile } from 'fs/promises';
import type { WorkflowOrigin } from '../schemas';
import { BUNDLED_WORKFLOWS } from '../defaults/bundled-defaults';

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
