import { chooseRemote, type RemoteChoice, toRepoPath } from '@archon/git';
import type { WorkflowConfig } from './deps';

/**
 * The remote a run reads its landing branch from: the configured `worktree.remote`, else the
 * repository's own choice (`chooseRemote`), which may be none or ambiguous. Throws on a git error.
 */
export async function resolveRunRemote(
  config: Pick<WorkflowConfig, 'remote'>,
  cwd: string
): Promise<RemoteChoice> {
  if (config.remote) return { kind: 'remote', name: config.remote };
  return chooseRemote(toRepoPath(cwd));
}
