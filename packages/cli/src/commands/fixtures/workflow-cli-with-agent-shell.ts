import { mock } from 'bun:test';
import { join } from 'node:path';

// The Claude provider process runs a stand-in for Claude Code whose agent shell
// commits state, or the stand-in ARCHON_TEST_AGENT_SHELL names among the provider's
// fixtures; the CLI, engine, provider process and provider stay real. The processes this CLI
// starts re-enter this file, so a run's executor uses the stand-in too.
const { getSourceProviderEntry } = await import('@archon/paths');
const paths = await import('@archon/paths');
const agentShell = join(
  import.meta.dir,
  '../../../../providers/src/claude/fixtures',
  `${process.env.ARCHON_TEST_AGENT_SHELL || 'agent-shell'}.ts`
);
mock.module('@archon/paths', () => ({
  ...paths,
  getSourceProviderEntry: (id: string): string =>
    id === 'claude' ? agentShell : getSourceProviderEntry(id),
}));

const cliCommand = await import('@archon/paths/cli-command');
mock.module('@archon/paths/cli-command', () => ({
  ...cliCommand,
  archonCliInvocation: (): [string, ...string[]] => [
    process.execPath,
    '--no-env-file',
    import.meta.path,
  ],
}));

await import('../../cli');
