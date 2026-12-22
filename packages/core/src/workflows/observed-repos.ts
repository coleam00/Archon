/**
 * Which repositories the project of an open wait owns: the one place an observation pass
 * decides it. A source plugin plans its reads for a pinned binding by `pinnedRead`, and the
 * engine's guard on the forge admits a read by `owns`, so the two cannot disagree.
 */
import type {
  ObservedItemWait,
  PinnedRead,
  PinnedReadOf,
} from '@archon/workflows/webhook-source-plugin';
import { checkoutHasRemote, foreignRepo } from '../services/registration-remote';
import { remoteIdentity } from '../services/project-registration-identity';

export interface ObservedRepos {
  /**
   * Whether the project of the run that left `wait` owns the repository at `remote`: its
   * registered URL, or a remote of its checkout, points there. Rejects when the checkout's
   * remotes cannot be read.
   */
  owns(wait: ObservedItemWait, remote: string): Promise<boolean>;
  pinnedRead: PinnedReadOf;
}

/**
 * The answers for one pass, each asked of Git once. `checkouts` is the project checkout of
 * each open wait's run, by run id; a run without a project has none.
 */
export function observedRepos(checkouts: ReadonlyMap<string, string>): ObservedRepos {
  const kept = new Map<string, Promise<unknown>>();
  const once = <T>(key: readonly string[], ask: () => Promise<T>): Promise<T> => {
    const id = JSON.stringify(key);
    const answer = (kept.get(id) as Promise<T> | undefined) ?? ask();
    kept.set(id, answer);
    return answer;
  };
  /**
   * The URL the wait's project reads the repository at `remote` by, or null when it does not
   * own it: its registered URL, whatever the spelling of `remote`, else `remote` when its
   * checkout has a remote there. A registered hosted URL is compared without Git.
   */
  const readAt = async (wait: ObservedItemWait, remote: string): Promise<string | null> => {
    if (wait.remote === remote) return remote;
    const cwd = checkouts.get(wait.runId);
    if (cwd === undefined) return null;
    try {
      const registered =
        wait.remote !== null &&
        (await remoteIdentity(wait.remote, cwd)) === (await remoteIdentity(remote, cwd));
      if (registered) return wait.remote;
      return (await once(['remote', cwd, remote], () => checkoutHasRemote(cwd, remote)))
        ? remote
        : null;
    } catch (error) {
      throw new Error(`the remotes of '${cwd}' cannot be read: ${(error as Error).message}`);
    }
  };
  const pinnedRead: PinnedReadOf = async ({ wait, repo, cwd }): Promise<PinnedRead> => {
    const remote = `https://${repo.host}/${repo.path}`;
    let unreadable: string | undefined;
    try {
      const at = await readAt(wait, remote);
      if (at !== null) return { kind: 'read', remote: at };
    } catch (error) {
      unreadable = (error as Error).message;
    }
    // A binding whose own launch checkout has the repository is another project's: this
    // wait's checkout has no remote there, or cannot be read while the launch checkout can.
    const launchProblem = await once(['launch', cwd, remote], () => foreignRepo(cwd, repo));
    if (launchProblem === undefined) return { kind: 'other-project' };
    return unreadable === undefined
      ? { kind: 'unserved', reason: launchProblem }
      : { kind: 'failed', reason: unreadable };
  };
  return {
    owns: async (wait, remote) => (await readAt(wait, remote)) !== null,
    pinnedRead,
  };
}
