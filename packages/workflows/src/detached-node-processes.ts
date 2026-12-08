import type { ChildProcess } from 'node:child_process';
import type { OwnedTree } from '@archon/paths/owned-tree';
import type { ProcessGroupStop } from '@archon/paths/plugin-process';

import { COMPLETED_HOST_COMMAND_WARNING } from './host-command-cleanup';

export interface PreparedNodeTermination {
  groups: ProcessGroupStop[];
  ready: Promise<string[]>;
  release(): void;
}

/**
 * The node trees of a detached run owner. Each is an owned tree, so its keeper holds the
 * group and a stop reaches it whether or not its root was reaped.
 */
export class DetachedNodeProcesses {
  readonly mode = 'detached-posix';
  ended = false;
  private readonly trees = new Map<number, OwnedTree>();
  private hasStartedCommands = false;
  private preparation:
    | { result: PreparedNodeTermination; stops: Promise<string[]>; settled: Promise<void> }
    | undefined;

  get held(): boolean {
    return this.preparation !== undefined;
  }

  record(tree: OwnedTree): void {
    if (tree.child.pid === undefined) return;
    this.hasStartedCommands = true;
    this.trees.set(tree.child.pid, tree);
  }

  forget(tree: OwnedTree): void {
    if (tree.child.pid !== undefined) this.trees.delete(tree.child.pid);
  }

  async waitForOutput(child: ChildProcess): Promise<boolean> {
    const deadline = Date.now() + 1000;
    while ([child.stdout, child.stderr].some(stream => stream && !stream.readableEnded)) {
      if (Date.now() >= deadline) return false;
      await new Promise<void>(resolve => setTimeout(resolve, 25));
    }
    return true;
  }

  /** SIGKILL every recorded tree; resolves to the trees that could not be shown ended. */
  private stopTrees(): Promise<string[]> {
    return Promise.all(
      [...this.trees].map(([pgid, tree]) =>
        tree.stop('SIGKILL').then(
          () => undefined,
          (error: unknown) =>
            `node process group ${String(pgid)} (${error instanceof Error ? error.message : String(error)})`
        )
      )
    ).then(failures => failures.filter((failure): failure is string => failure !== undefined));
  }

  prepareTermination(): PreparedNodeTermination {
    if (this.preparation) return this.preparation.result;
    let releaseHold!: () => void;
    const settled = new Promise<void>(resolve => {
      releaseHold = resolve;
    });
    // Every recorded group is still held by its keeper, so the controller may confirm it.
    const groups: ProcessGroupStop[] = [...this.trees.keys()].map(pgid => ({
      pgid,
      leaderReaped: false,
    }));
    const stops = this.stopTrees();
    const result: PreparedNodeTermination = {
      groups,
      ready: Promise.all([
        stops,
        Promise.all([...this.trees.values()].map(tree => this.waitForOutput(tree.child))),
      ]).then(([failures, closed]) => {
        const warnings = failures.map(failure => `Could not stop ${failure}.`);
        if (!closed.every(Boolean))
          warnings.push(
            "Some process outside the run's process group still holds the node's output; it was not signalled. Find it with lsof on the run's checkout before reusing or removing the checkout."
          );
        if (this.hasStartedCommands) warnings.push(COMPLETED_HOST_COMMAND_WARNING);
        return warnings;
      }),
      release: () => {
        if (this.preparation?.result !== result) return;
        this.preparation = undefined;
        releaseHold();
      },
    };
    this.preparation = { result, stops, settled };
    return result;
  }

  async waitForRelease(): Promise<void> {
    while (this.preparation) await this.preparation.settled;
  }

  async end(): Promise<void> {
    this.ended = true;
    const failures = await (this.preparation?.stops ?? this.stopTrees());
    if (failures.length > 0)
      throw new Error(`Could not stop node process trees: ${failures.join(', ')}`);
  }
}
