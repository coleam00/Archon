import type { ChildProcess } from 'node:child_process';
import type { OwnedTree } from '@archon/paths/owned-tree';
import { awaitProcessGroupsGone } from '@archon/paths/plugin-process';
import { describeProcess, type TreeProcess } from '@archon/paths/windows-process-tree';

/** A process tree a host node started, as whoever ends it sees it. */
export interface NodeTree {
  /** The node it ran for; undefined for a command no run started. */
  nodeId: string | undefined;
  /** The root's pid, which is the group id. */
  pgid: number;
  /** Undefined once nothing of the tree itself is left. */
  tree: OwnedTree | undefined;
  /**
   * The node's output: `open` while the node runs, `ended` once it closed, or `held` when it
   * stayed open after the tree was ended, so a process outside the tree still writes it.
   */
  output: 'open' | 'ended' | 'held';
}

/**
 * Per run id, what its ended nodes left in this process. `subprocess.ts` adds to it when a host
 * run node ends (`keepForRun`); the run's end stops it (`endRunProcessTrees`).
 */
const runTrees = new Map<string, NodeTree[]>();

/** What every run's ended nodes left in this process. */
export function keptRunTrees(): NodeTree[] {
  return [...runTrees.values()].flat();
}

/** Forget what run `runId`'s nodes left: it was confirmed gone, or a run hold names it now. */
export function forgetRunTrees(runId: string): void {
  runTrees.delete(runId);
}

/** A host run node's process tree as it ends (`subprocess.ts` `OwnedGroup`). */
interface EndedNodeTree {
  runId: string;
  nodeId: string;
  /** The root's pid; undefined when it never spawned. */
  pgid: number | undefined;
  tree: OwnedTree;
  /** A SIGKILL stop ended the tree: nothing is left of it. */
  killed: boolean;
  /** The node's output stayed open after its tree was stopped. */
  outputHeld: boolean;
  /** Why a stop of the tree failed. */
  terminationError?: Error;
}

/**
 * Keep for the run what its ended node left: a tree a stop could not end, one its keeper lists
 * members of or cannot list, and a process outside the tree that still holds the node's output.
 * Resolves to whether the run now owns the tree; the caller releases one it does not, so a long
 * run does not keep a keeper per node.
 */
export async function keepForRun(node: EndedNodeTree): Promise<boolean> {
  const { runId, nodeId, pgid, outputHeld } = node;
  if (pgid === undefined) return false;
  const left = await leftOf(node);
  // The members left in the tree may be what holds the output; the run's end stops them.
  const output = outputHeld && left !== 'members' ? 'held' : 'ended';
  const tree = left === 'nothing' ? undefined : node.tree;
  if (tree === undefined && output === 'ended') return false;
  runTrees.set(runId, [...(runTrees.get(runId) ?? []), { nodeId, pgid, tree, output }]);
  return tree !== undefined;
}

async function leftOf(node: EndedNodeTree): Promise<'nothing' | 'members' | 'unknown'> {
  if (node.killed) return 'nothing';
  if (node.terminationError) return 'unknown';
  try {
    return (await node.tree.members()).length === 0 ? 'nothing' : 'members';
  } catch {
    // A tree that cannot be listed proves nothing: the run's end stops it or reports it.
    return 'unknown';
  }
}

/** Whether `child`'s output streams end within a second. */
export async function outputEnds(child: ChildProcess): Promise<boolean> {
  const deadline = Date.now() + 1000;
  while ([child.stdout, child.stderr].some(stream => stream && !stream.readableEnded)) {
    if (Date.now() >= deadline) return false;
    await new Promise<void>(resolve => setTimeout(resolve, 25));
  }
  return true;
}

/** SIGKILL each tree through its keeper; resolves to the trees a stop failed for, and why. */
export async function killTrees(trees: readonly NodeTree[]): Promise<Map<NodeTree, string>> {
  const failures = new Map<NodeTree, string>();
  await Promise.all(
    trees.map(async entry => {
      if (entry.tree === undefined) return;
      try {
        if (!(await entry.tree.stop('SIGKILL')))
          failures.set(entry, 'its root exited, and the tree can no longer be reached');
      } catch (error) {
        failures.set(entry, error instanceof Error ? error.message : String(error));
      }
    })
  );
  return failures;
}

const ofNode = ({ nodeId }: NodeTree): string => (nodeId === undefined ? '' : ` of node ${nodeId}`);

/**
 * One line per tree whose output a process outside it still holds, read once the trees were
 * stopped. That process left the node's group, so it cannot be listed or signalled.
 */
export async function outputHolders(trees: readonly NodeTree[]): Promise<string[]> {
  const held = await Promise.all(
    trees.map(async ({ tree, output }) =>
      output === 'open' && tree !== undefined ? !(await outputEnds(tree.child)) : output === 'held'
    )
  );
  return trees
    .filter((_, index) => held[index])
    .map(
      entry =>
        `a process outside process group ${String(entry.pgid)}${ofNode(entry)} still holds the ` +
        "node's output; it was not signalled, find it with lsof on the checkout"
    );
}

/** How long what is left of the trees has to leave the process listing. */
const TREE_CONFIRM_MS = 5000;
const TREE_CONFIRM_POLL_MS = 25;

/**
 * End `trees` and confirm them gone: SIGKILL each through its keeper, then wait for its process
 * group to leave the process listing (`awaitProcessGroupsGone`), or on Windows for the process
 * table to show nothing of a tree whose stop failed (`stillListed`). The listing decides, so a
 * tree that is already gone needs no stop to succeed. Returns what could not be confirmed gone,
 * one line each, naming the process group and the node; empty when everything is gone.
 */
export async function endTrees(trees: readonly NodeTree[]): Promise<string[]> {
  const failures = await killTrees(trees);
  const running = await stillRunning(trees, failures);
  return [
    ...[...running].map(
      ([entry, reason]) => `process group ${String(entry.pgid)}${ofNode(entry)} (${reason})`
    ),
    ...(await outputHolders(trees)),
  ];
}

/** The trees not confirmed gone, each with why. */
async function stillRunning(
  trees: readonly NodeTree[],
  failures: ReadonlyMap<NodeTree, string>
): Promise<ReadonlyMap<NodeTree, string>> {
  if (process.platform === 'win32') return stillListed(failures);
  const owned = trees.filter(entry => entry.tree !== undefined);
  const stopped = owned.filter(entry => !failures.has(entry)).map(entry => entry.pgid);
  try {
    const running = new Set([
      ...(await awaitProcessGroupsGone(stopped, TREE_CONFIRM_MS)),
      // Nothing signalled these, so waiting for them proves nothing.
      ...(await awaitProcessGroupsGone(
        [...failures.keys()].map(entry => entry.pgid),
        0
      )),
    ]);
    return new Map(
      owned
        .filter(entry => running.has(entry.pgid))
        .map(entry => [entry, failures.get(entry) ?? 'still running after SIGKILL'])
    );
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    return new Map(owned.map(entry => [entry, reason]));
  }
}

/**
 * Windows lists no process groups. A stop there confirms its own tree, so only the trees a stop
 * failed for are looked up, all until one deadline (`leftUntil`).
 */
async function stillListed(
  failures: ReadonlyMap<NodeTree, string>
): Promise<ReadonlyMap<NodeTree, string>> {
  const deadline = Date.now() + TREE_CONFIRM_MS;
  const running = new Map<NodeTree, string>();
  await Promise.all(
    [...failures].map(async ([entry, reason]) => {
      try {
        const left = await leftUntil(deadline, entry.tree);
        if (left.length > 0)
          running.set(entry, `${reason}: ${left.map(describeProcess).join(', ')}`);
      } catch (error) {
        running.set(entry, error instanceof Error ? error.message : String(error));
      }
    })
  );
  return running;
}

/**
 * The processes of `tree` the process table still shows at `deadline`; none as soon as it shows none.
 * A process on its way out stays in the table for a moment, so one read does not tell it from a
 * process that stays. Rejects at the first read that fails: such a table confirms nothing.
 */
async function leftUntil(deadline: number, tree: OwnedTree | undefined): Promise<TreeProcess[]> {
  while (true) {
    const left = (await tree?.members()) ?? [];
    if (left.length === 0 || Date.now() >= deadline) return left;
    await new Promise<void>(resolve => setTimeout(resolve, TREE_CONFIRM_POLL_MS));
  }
}

/** End what run `runId`'s ended nodes left in this process (`endTrees`). */
export function endKeptTrees(runId: string): Promise<string[]> {
  return endTrees(runTrees.get(runId) ?? []);
}
