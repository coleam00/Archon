/** The project scope of an operator list read, taken from the working directory. */
import { attentionProjectForCwd } from '@archon/core/operations/attention-queue';
import type { WorkflowHost } from '@archon/core/workflows/host-store';

/**
 * `input` of a list read with its scope: given no `--project` or `--all`, the working
 * directory's project, as the command's own list reads it; core takes the scope only from the
 * input. `project` names only a registered project, so an unregistered directory is refused:
 * `flag` is the one that selected the read, and `without` says what the command does there.
 */
export async function scopedToCwd<I extends { project?: string; all?: true }>(
  host: WorkflowHost,
  cwd: string,
  input: I,
  flag: string,
  without: string
): Promise<I> {
  if (input.project !== undefined || input.all === true) return input;
  const project = await attentionProjectForCwd(host.records.codebases, cwd);
  if (project.codebaseId === null)
    throw new Error(
      `This directory is not a registered project, so \`${flag}\` has no project to scope to. ` +
        `Pass --all, or register it with \`archon project add --path <dir>\`; ${without}`
    );
  return { ...input, project: project.codebaseId };
}
