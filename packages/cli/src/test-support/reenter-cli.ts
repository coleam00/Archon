import { mock } from 'bun:test';

/**
 * Make `entry`, a file that wraps the CLI, the command that re-enters the CLI in this process,
 * so the detached processes the CLI starts (a run's executor, a resumed run's owner) run the
 * wrapper too. Call it before importing the CLI. Nodes still get the real CLI:
 * `publishArchonCliCommand` reads the module's own function.
 */
export async function reenterCliThrough(entry: string): Promise<void> {
  const cliCommand = await import('@archon/paths/cli-command');
  mock.module('@archon/paths/cli-command', () => ({
    ...cliCommand,
    archonCliInvocation: (): [string, ...string[]] => [process.execPath, '--no-env-file', entry],
  }));
}
