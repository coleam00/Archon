// @archon-test-isolated
/**
 * `archon workflow cancel` on a run whose agent hangs leaves no process of its provider. The
 * Claude binary is a shell script that ignores SIGTERM and never lists its plugins. POSIX only: on Windows
 * the run owner's job ends everything in it, which detached-run-tree.integration.spec.ts proves.
 */
import { expect, test } from 'bun:test';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { processHasExited, testTimeout } from '@archon/paths/test-utils';
import { CliTestScope } from '../test-support/cli-test-scope';

const CLI_ENTRY = join(import.meta.dir, '..', 'cli.ts');

async function until(what: string, check: () => boolean): Promise<void> {
  const deadline = Date.now() + testTimeout(20_000);
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`);
    await Bun.sleep(50);
  }
}

test.skipIf(process.platform === 'win32')(
  'cancelling a run whose provider hangs ends the provider and the binary it started',
  async () => {
    const scope = new CliTestScope(realpathSync(mkdtempSync(join(tmpdir(), 'cancel-hung-'))));
    const [project, home, claude, started] = ['project', 'home', 'claude', 'started'].map(name =>
      join(scope.root, name)
    ) as [string, string, string, string];
    try {
      mkdirSync(join(project, '.archon', 'workflows'), { recursive: true });
      mkdirSync(home);
      writeFileSync(join(home, 'config.yaml'), 'store: files\n');
      writeFileSync(
        join(project, '.archon', 'workflows', 'ask.yaml'),
        `name: ask
description: Asks an agent that never answers
provider: claude
worktree:
  enabled: false
nodes:
  - id: ask
    prompt: Say hello
`
      );
      // It answers every command but the plugin list the turn asks for. It records its own pid,
      // then its parent's: the provider process.
      writeFileSync(
        claude,
        `#!/bin/sh\n[ "$1" = plugin ] || { echo '99.0.0 (Claude Code)'; exit 0; }\ntrap '' TERM\necho "$$ $PPID" > '${started}.tmp' && mv '${started}.tmp' '${started}'\nwhile :; do sleep 1; done\n`,
        { mode: 0o755 }
      );
      const env = {
        ...process.env,
        ARCHON_HOME: home,
        ARCHON_TELEMETRY_DISABLED: '1',
        ARCHON_USER_ID: 'operator',
        ANTHROPIC_API_KEY: 'fixture-key',
        CLAUDE_BIN_PATH: claude,
        DATABASE_URL: '',
        WORKFLOW_ID: '',
        ARCHON_NODE_EXECUTION: '',
      };
      const cli = async (...args: string[]): Promise<string> => {
        const { code, output, error } = await scope.run(
          [process.execPath, CLI_ENTRY, ...args],
          project,
          env
        );
        expect(code, output + error).toBe(0);
        return output;
      };
      await cli('project', 'add', '--path', project, '--folder', '--name', 'project');
      const run = ['workflow', 'run', '--workflow', 'ask', '--project', 'project', '--no-follow'];
      const { runId } = JSON.parse(await cli(...run, '--json')) as { runId: string };
      await until('the provider to start its binary', () => existsSync(started));
      const pids = readFileSync(started, 'utf8').trim().split(' ').map(Number);
      expect(pids.map(processHasExited)).toEqual([false, false]);

      await cli('workflow', 'cancel', '--run', runId);
      await until('the provider to end', () => pids.every(processHasExited));
    } finally {
      await scope.close();
    }
  },
  testTimeout(60_000)
);
