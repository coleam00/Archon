/**
 * Which repositories the project of an open wait owns: the one place an observation pass
 * decides it. A source plugin plans its reads for a pinned binding by `pinnedRead`, and the
 * engine's guard on the forge admits only what it answered (`admits`), so the two cannot
 * disagree.
 */
import type {
  ObservedItemWait,
  PinnedRead,
  PinnedReadOf,
} from '@archon/workflows/webhook-source-plugin';
import { checkoutHasRemote, foreignRepo } from '../services/registration-remote';
import { remoteIdentity } from '../services/project-registration-identity';

type RemoteAliases = Readonly<Record<string, string>>;

export interface ObservedRepos {
  /** Whether `wait` may be read at `remote`: its registered URL, or one `pinnedRead` gave it. */
  admits(wait: ObservedItemWait, remote: string): boolean;
  pinnedRead: PinnedReadOf;
  /**
   * Whether the project of `wait` owns `repo`, for picking the waits a delivery is about. True
   * when Git cannot say: a read too many is harmless, and the read then reports why it fails.
   */
  owns(
    wait: ObservedItemWait,
    repo: { host: string; path: string },
    remoteAliases: RemoteAliases
  ): Promise<boolean>;
}

/**
 * The answers for one pass, each asked of Git once. `checkouts` is the project checkout of
 * each open wait's run, by run id; a run without a project has none.
 */
export function observedRepos(checkouts: ReadonlyMap<string, string>): ObservedRepos {
  const kept = new Map<string, Promise<unknown>>();
  const once = <T>(key: readonly unknown[], ask: () => Promise<T>): Promise<T> => {
    const id = JSON.stringify(key);
    const answer = (kept.get(id) as Promise<T> | undefined) ?? ask();
    kept.set(id, answer);
    return answer;
  };
  /**
   * The URL the wait's project reads the repository at `remote` by, or null when it does not
   * own it: its registered URL, whatever its spelling, else `remote` when its checkout has a
   * remote there. A registered hosted URL is compared without Git.
   */
  const readAt = async (
    wait: ObservedItemWait,
    remote: string,
    aliases: RemoteAliases | undefined
  ): Promise<string | null> => {
    const cwd = checkouts.get(wait.runId);
    if (cwd === undefined) return null;
    try {
      const registered =
        wait.remote !== null &&
        (await remoteIdentity(wait.remote, cwd, aliases)) ===
          (await remoteIdentity(remote, cwd, aliases));
      if (registered) return wait.remote;
      const has = await once(['remote', cwd, remote, aliases], () =>
        checkoutHasRemote(cwd, remote, aliases)
      );
      return has ? remote : null;
    } catch (error) {
      throw new Error(`the remotes of '${cwd}' cannot be read: ${(error as Error).message}`);
    }
  };
  const granted = new Set<string>();
  const grant = (wait: ObservedItemWait, remote: string): string =>
    JSON.stringify([wait.runId, remote]);
  const pinnedRead: PinnedReadOf = async ({
    wait,
    repo,
    remoteAliases,
    cwd,
  }): Promise<PinnedRead> => {
    const remote = `https://${repo.host}/${repo.path}`;
    let unreadable: string | undefined;
    try {
      const at = await readAt(wait, remote, remoteAliases);
      if (at !== null) {
        granted.add(grant(wait, at));
        return { kind: 'read', remote: at };
      }
    } catch (error) {
      unreadable = (error as Error).message;
    }
    // A binding whose own launch checkout has the repository is another project's: this
    // wait's checkout has no remote there, or cannot be read while the launch checkout can.
    const launchProblem = await once(['launch', cwd, remote, remoteAliases], () =>
      foreignRepo(cwd, repo, remoteAliases)
    );
    if (launchProblem === undefined) return { kind: 'other-project' };
    return unreadable === undefined
      ? { kind: 'unserved', reason: launchProblem }
      : { kind: 'failed', reason: unreadable };
  };
  return {
    admits: (wait, remote) => wait.remote === remote || granted.has(grant(wait, remote)),
    pinnedRead,
    owns: async (wait, repo, remoteAliases) => {
      try {
        const remote = `https://${repo.host}/${repo.path}`;
        return (await readAt(wait, remote, remoteAliases)) !== null;
      } catch {
        return true;
      }
    },
  };
}
