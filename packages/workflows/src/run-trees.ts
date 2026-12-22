import type { OwnedTree } from '@archon/paths/owned-tree';
import { confirmProcessGroupsGone } from '@archon/paths/plugin-process';

/** What a run's node left for the run to end: a tree still owned, or a stop that already failed. */
export interface RunTreeEntry {
  nodeId: string;
  pgid: number;
  /** Still owned, with members left running; the run's end stops it. */
  tree?: OwnedTree;
  /** Why the tree was already known not to be gone. */
  unconfirmed?: string;
}

/**
 * Per run id, the trees its nodes left in this process. `subprocess.ts` adds to it when a host
 * run node ends (`keepForRun`); the run's end takes its own (`endRunTrees`).
 */
const runTrees = new Map<string, RunTreeEntry[]>();

/** A host run node's process tree as it ends (`subprocess.ts` `OwnedGroup`). */
interface EndedNodeTree {
  runId: string;
  nodeId: string;
  /** The root's pid, which is the group id; undefined when it never spawned. */
  pgid: number | undefined;
  tree: OwnedTree;
  /** A SIGKILL stop ended the tree: nothing is left of it. */
  killed: boolean;
  /** Why a stop of the tree failed. */
  terminationError?: Error;
  posix: boolean;
}

/**
 * Whether the run keeps the node's tree: one a stop could not end, or one its keeper lists
 * members of, or cannot list. A tree with nothing left is released by the caller, so a long
 * run does not keep a keeper per node. On Windows a tree whose root exited cannot be listed or
 * reached any more, so the run keeps it and its end reports it unconfirmed.
 */
export async function keepForRun(node: EndedNodeTree): Promise<'none' | 'tree' | 'unconfirmed'> {
  const { runId, nodeId, pgid, tree } = node;
  if (pgid === undefined || node.killed) return 'none';
  const keep = <K extends 'tree' | 'unconfirmed'>(
    kept: K,
    entry: { tree: OwnedTree } | { unconfirmed: string }
  ): K => {
    const entries = runTrees.get(runId) ?? [];
    entries.push({ nodeId, pgid, ...entry });
    runTrees.set(runId, entries);
    return kept;
  };
  if (node.terminationError)
    return keep('unconfirmed', { unconfirmed: node.terminationError.message });
  if (!node.posix) return keep('tree', { tree });
  try {
    if ((await tree.members()).length === 0) return 'none';
  } catch {
    // A tree its keeper cannot list proves nothing: the run's end stops it or reports it.
  }
  return keep('tree', { tree });
}

/** Every tree any run still owns, taken out of the registry, for a process that ends them all. */
export function takeAllRunTrees(): OwnedTree[] {
  const trees = [...runTrees.values()].flatMap(entries =>
    entries.flatMap(entry => (entry.tree ? [entry.tree] : []))
  );
  runTrees.clear();
  return trees;
}

/** How long the run's end waits for a stopped tree's process group to leave the listing. */
const RUN_TREE_CONFIRM_MS = 5000;

/**
 * End every tree the nodes of run `runId` left running in this process, and confirm them gone:
 * SIGKILL each through its keeper, then wait for its process group to leave the process listing
 * (`confirmProcessGroupsGone`, as a detached node's deadline does). `settled` sees each tree
 * once its stop has been tried. Returns what could not be confirmed gone, one line per tree,
 * naming its process group and node; empty when everything the run started is gone.
 */
export async function endRunTrees(
  runId: string,
  settled: (tree: OwnedTree) => void
): Promise<string[]> {
  const entries = runTrees.get(runId) ?? [];
  runTrees.delete(runId);
  const unconfirmed: string[] = [];
  const stopped: RunTreeEntry[] = [];
  const failed = (entry: RunTreeEntry, reason: string): void => {
    unconfirmed.push(`process group ${String(entry.pgid)} of node ${entry.nodeId} (${reason})`);
  };
  await Promise.all(
    entries.map(async entry => {
      if (entry.tree === undefined) return failed(entry, entry.unconfirmed ?? 'not stopped');
      try {
        if (await entry.tree.stop('SIGKILL')) stopped.push(entry);
        else failed(entry, 'its root exited, and the tree can no longer be reached');
      } catch (error) {
        failed(entry, error instanceof Error ? error.message : String(error));
      } finally {
        settled(entry.tree);
      }
    })
  );
  if (process.platform === 'win32' || stopped.length === 0) return unconfirmed;
  try {
    await confirmProcessGroupsGone(
      stopped.map(entry => entry.pgid),
      RUN_TREE_CONFIRM_MS
    );
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    for (const entry of stopped) failed(entry, reason);
  }
  return unconfirmed;
}
