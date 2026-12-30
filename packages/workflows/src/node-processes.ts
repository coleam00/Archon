import type { OwnedTree } from '@archon/paths/owned-tree';
import type { ProcessGroupStop } from '@archon/paths/plugin-process';
import { endTrees, keptRunTrees, killTrees, outputHolders, type NodeTree } from './run-trees';

export interface PreparedNodeTermination {
  groups: ProcessGroupStop[];
  /** What the owner alone can see once its trees are stopped: who still holds a node's output. */
  ready: Promise<string[]>;
  release(): void;
}

/**
 * The host node trees of one process that owns runs (`recordNodeProcessTrees`). Each is an owned
 * tree, so its keeper holds the group and a stop reaches it whether or not its root was reaped.
 *
 * While the owner is `held`, no node of it settles and no run of it ends (`waitForRelease`):
 * whoever stops the trees records the run's end before the executor can see its nodes die.
 */
export class NodeProcesses {
  ended = false;
  /** The trees of running nodes. What an ended node left is its run's (`keptRunTrees`). */
  private readonly running = new Map<OwnedTree, NodeTree>();
  private preparation: PreparedNodeTermination | undefined;
  private hold: ReturnType<typeof Promise.withResolvers<void>> | undefined;

  /** `detached-posix`: the owner is a detached CLI process, whose controller stops its trees. */
  constructor(readonly mode: 'shared' | 'detached-posix') {}

  get held(): boolean {
    return this.hold !== undefined;
  }

  async waitForRelease(): Promise<void> {
    while (this.hold) await this.hold.promise;
  }

  /** Let nodes settle and runs end again; an ended owner still starts no node. */
  release(): void {
    this.hold?.resolve();
    this.hold = undefined;
  }

  record(tree: OwnedTree, nodeId: string | undefined): void {
    const pgid = tree.child.pid;
    if (pgid !== undefined) this.running.set(tree, { nodeId, pgid, tree, output: 'open' });
  }

  forget(tree: OwnedTree): void {
    this.running.delete(tree);
  }

  private trees(): NodeTree[] {
    return [...this.running.values(), ...keptRunTrees()];
  }

  /** Stop every tree for a controller, which confirms the groups gone once this owner is. */
  prepareTermination(): PreparedNodeTermination {
    if (this.preparation) return this.preparation;
    this.hold ??= Promise.withResolvers<void>();
    const trees = this.trees();
    const result: PreparedNodeTermination = {
      groups: trees
        .filter(({ tree }) => tree !== undefined)
        .map(({ pgid }) => ({ pgid, leaderReaped: false })),
      ready: killTrees(trees).then(() => outputHolders(trees)),
      release: () => {
        if (this.preparation !== result) return;
        this.preparation = undefined;
        // An owner that ended for good stays held until it is released itself.
        if (!this.ended) this.release();
      },
    };
    this.preparation = result;
    return result;
  }

  /**
   * End every tree and refuse every later node. Resolves to what could not be confirmed gone,
   * for the caller to hold the run it ends. The owner stays held until `release`.
   */
  end(): Promise<string[]> {
    this.ended = true;
    this.hold ??= Promise.withResolvers<void>();
    return endTrees(this.trees());
  }
}
