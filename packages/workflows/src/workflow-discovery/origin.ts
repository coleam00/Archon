import { readFile } from 'fs/promises';
import { basename } from 'path';
import type { WorkflowOrigin } from '../schemas';
import { BUNDLED_WORKFLOWS, BUNDLED_WORKFLOW_PATHS } from '../defaults/bundled-defaults';

/**
 * The file name and raw text of the place discovery read a workflow from. The text is
 * read as stored, not re-serialized, so a writer can compare bytes and keep comments.
 */
export async function readWorkflowOrigin(
  origin: WorkflowOrigin
): Promise<{ filename: string; content: string }> {
  if (origin.kind === 'file') {
    return { filename: basename(origin.path), content: await readFile(origin.path, 'utf-8') };
  }
  const path = BUNDLED_WORKFLOW_PATHS[origin.key];
  const content = BUNDLED_WORKFLOWS[origin.key];
  if (path === undefined || content === undefined) {
    throw new Error(`Bundled workflow "${origin.key}" is not embedded in this build.`);
  }
  return { filename: basename(path), content };
}
