/** The project scope of an operator list read, taken from the working directory. */
import { existsSync } from 'node:fs';
import { attentionProjectForCwd } from '@archon/core/operations/attention-queue';
import {
  findCodebaseForCheckoutPath,
  resolveCodebaseForPath,
} from '@archon/core/services/codebase-checkout-resolver';
import type { WorkflowHost } from '@archon/core/workflows/host-store';

type ProjectScope = { project?: string; all?: true };

/** Finds the id of the registered project a directory is in; null when it is in none. */
type CwdProject = (host: WorkflowHost, cwd: string) => Promise<string | null>;

/** The project `workflow attention` lists from a directory. */
export const attentionProject: CwdProject = async (host, cwd) =>
  (await attentionProjectForCwd(host.records.codebases, cwd)).codebaseId;

/**
 * The project `workflow runs` lists from a directory: that of its checkout's root, where the
 * commands that take a run id resolve a short one, so an id listed there resolves there.
 */
export const runsProject: CwdProject = async ({ records: { codebases } }, cwd) => {
  const { codebase, repoRoot } = await resolveCodebaseForPath(cwd, codebases);
  const ofRoot = repoRoot === null ? null : await findCodebaseForCheckoutPath(repoRoot, codebases);
  return (ofRoot ?? codebase)?.id ?? null;
};

/**
 * `input` of a list read with its scope: given no `--project` or `--all`, the working
 * directory's project, as the command's own list reads it; core takes the scope only from the
 * input. A directory in no registered project leaves the scope open: the whole install.
 */
export async function scopedToCwdProject<I extends ProjectScope>(
  host: WorkflowHost,
  cwd: string,
  input: I,
  projectOf: CwdProject
): Promise<I> {
  if (input.project !== undefined || input.all === true) return input;
  if (!existsSync(cwd)) throw new Error(`Directory does not exist: ${cwd}`);
  const project = await projectOf(host, cwd);
  return project === null ? input : { ...input, project };
}

/**
 * `scopedToCwdProject`, for a read that refuses a directory in no registered project rather than
 * read the whole install unasked: `flag` is the one that selected the read, and `without` says
 * what the command does there.
 */
export async function scopedToCwd<I extends ProjectScope>(
  host: WorkflowHost,
  cwd: string,
  input: I,
  projectOf: CwdProject,
  flag: string,
  without: string
): Promise<I> {
  const scoped = await scopedToCwdProject(host, cwd, input, projectOf);
  if (scoped.project === undefined && scoped.all !== true)
    throw new Error(
      `This directory is not a registered project, so \`${flag}\` has no project to scope to. ` +
        `Pass --all, or register it with \`archon project add --path <dir>\`; ${without}`
    );
  return scoped;
}
