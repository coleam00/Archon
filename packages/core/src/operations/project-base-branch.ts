/**
 * Setting a registered project's base branch, the rule the `projectSet` operator
 * operation (`archon project set`, `POST /api/project/set`) runs. It applies the rule registration applies
 * (`validateBaseBranch`), so a branch a project could not be registered with cannot be set
 * on it later either.
 */
import { createLogger } from '@archon/paths';
import { ProjectRegistrationError, validateBaseBranch } from '../handlers/clone';
import { CodebaseNotFoundError } from '../db/codebases';
import type { Codebase } from '../schemas/codebase';
import type { IWorkflowHostStore } from '../workflows/host-store';

let cachedLog: ReturnType<typeof createLogger> | undefined;
function getLog(): ReturnType<typeof createLogger> {
  if (!cachedLog) cachedLog = createLogger('operations.project-base-branch');
  return cachedLog;
}

/**
 * Pin `codebase` to `branch`, or with `null` let it follow its remote's default branch.
 * Refuses a folder project, an invalid branch name, and a branch the project's reachable
 * remote lacks, or with no remote a branch its checkout lacks (`ProjectRegistrationError`,
 * `ConfiguredBaseBranchNotFoundError`), with nothing written. Returns the updated row.
 */
export async function setProjectBaseBranch(
  codebases: Pick<IWorkflowHostStore['codebases'], 'updateCodebase' | 'getCodebase'>,
  codebase: Pick<Codebase, 'id' | 'name' | 'kind' | 'default_cwd'>,
  branch: string | null
): Promise<Codebase> {
  if (branch !== null) {
    if (codebase.kind === 'folder')
      throw new ProjectRegistrationError('Folder projects have no base branch.');
    await validateBaseBranch(codebase.default_cwd, branch);
  }
  await codebases.updateCodebase(codebase, { default_branch: branch });
  const updated = await codebases.getCodebase(codebase.id);
  if (!updated) throw new CodebaseNotFoundError(codebase.id);
  getLog().info({ codebaseId: codebase.id, branch }, 'project.base_branch_set');
  return updated;
}
