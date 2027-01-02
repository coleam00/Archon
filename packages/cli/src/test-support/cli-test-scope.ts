import { once } from 'node:events';
import { text } from 'node:stream/consumers';
import { isPathInside } from '@archon/paths';
import { type OwnedTree, spawnOwnedTree } from '@archon/paths/owned-tree';
import {
  isSameProcess,
  type ProcessEntry,
  processTableSupported,
  readOwnProcesses,
} from '@archon/paths/process-table';
import { removeTempTree } from '@archon/paths/test-utils';

/** How long what the closed scope's CLIs detached may take to end. */
const DETACHED_END_MS = 5000;

/** Runs CLI processes for a test under `root` and ends all of them, and what they started, on close. */
export class CliTestScope {
  private closed = false;
  private readonly trees = new Map<OwnedTree, Promise<unknown>>();

  constructor(readonly root: string) {}

  async run(
    [command = '', ...args]: readonly string[],
    cwd: string,
    env: NodeJS.ProcessEnv,
    input = ''
  ): Promise<{ output: string; error: string; code: number }> {
    if (this.closed) throw new Error('CLI test scope is closed');
    const tree = spawnOwnedTree(command, args, {
      cwd,
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsJob: true,
    });
    const { child } = tree;
    const settled = Promise.all([text(child.stdout), text(child.stderr), once(child, 'close')]);
    this.trees.set(tree, settled);
    child.stdin.end(input);
    const [output, error, [code]] = await settled;
    if (this.closed) throw new Error('CLI test scope is closed');
    return { output, error, code: code as number };
  }

  async close(): Promise<void> {
    this.closed = true;
    const trees = [...this.trees];
    this.trees.clear();
    await Promise.all(
      trees.map(async ([tree, settled]) => {
        await tree.stop();
        tree.release();
        await settled.catch(() => undefined);
      })
    );
    // On Windows a detached process is in its starter's job, so it ended above.
    if (processTableSupported) await this.endDetached();
    await removeTempTree(this.root);
  }

  /**
   * End the detached run owners the CLIs started, each a group of its own: every process whose
   * Archon home is under this scope's root.
   */
  private async endDetached(): Promise<void> {
    const deadline = Date.now() + DETACHED_END_MS;
    for (;;) {
      const left = readOwnProcesses().filter(entry => this.owns(entry));
      if (left.length === 0) return;
      if (Date.now() >= deadline)
        throw new Error(`Detached CLI processes still run: ${left.map(p => p.pid).join(', ')}`);
      left.forEach(endDetachedProcess);
      await Bun.sleep(20);
    }
  }

  private owns({ env }: ProcessEntry): boolean {
    return env.ARCHON_HOME !== undefined && isPathInside(this.root, env.ARCHON_HOME);
  }
}

/**
 * A process tree of an owner ends with it, through the tree's keeper, so a keeper is left to do
 * that and never signalled.
 */
function endDetachedProcess(entry: ProcessEntry): void {
  if (entry.args.includes('archon-keeper') || !isSameProcess(entry)) return;
  try {
    process.kill(entry.pid, 'SIGKILL');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
  }
}
