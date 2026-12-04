import { mock } from 'bun:test';
import { serveProvider } from '@archon/provider-contract/plugin';
import { installProviderLogSink } from '../../shared/plugin-logging';

// Stands in for Claude Code: the agent types `archon version` in its shell, a child
// process holding the environment the provider spawns Claude Code with, so `archon`
// resolves through that environment's PATH. The output lands in the node's cwd.
const sdk = await import('@anthropic-ai/claude-agent-sdk');
mock.module('@anthropic-ai/claude-agent-sdk', () => ({
  ...sdk,
  query: ({ options = {} }: Parameters<typeof sdk.query>[0]) =>
    Object.assign(
      (async function* () {
        yield { type: 'system', subtype: 'init', session_id: 'agent-shell-session', plugins: [] };
        const shell = Bun.spawn(['/bin/sh', '-c', 'archon version > agent-version.txt'], {
          cwd: options.cwd,
          env: options.env,
          stdout: 'ignore',
          stderr: 'pipe',
        });
        const [code, stderr] = await Promise.all([shell.exited, new Response(shell.stderr).text()]);
        yield {
          type: 'result',
          subtype: code === 0 ? 'success' : 'error_during_execution',
          is_error: code !== 0,
          session_id: 'agent-shell-session',
          total_cost_usd: 0,
          result: code === 0 ? 'ran' : stderr,
        };
      })(),
      {
        accountInfo: async () => ({
          email: 'agent-shell@example.com',
          subscriptionType: 'Claude Max',
          apiProvider: 'firstParty',
        }),
        close: (): void => undefined,
      }
    ),
}));
const { ClaudeProvider } = await import('@archon/providers/claude/provider');
const { descriptor } = await import('@archon/providers/claude/descriptor');
await serveProvider({
  descriptor,
  create: log => {
    installProviderLogSink(log);
    return new ClaudeProvider();
  },
});
