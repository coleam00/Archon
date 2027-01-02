// @archon-test-windows
/** Which Claude Code program `archon setup` offers to save as CLAUDE_BIN_PATH. */
import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test';
import { chmodSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as prompts from '@clack/prompts';
import { trackTempRoots } from '@archon/paths/test-utils';
import { classifyBinaryPath } from '@archon/providers/binary-resolution';
import * as resolver from '@archon/providers/claude/binary-resolver';
import { collectClaudeBinaryPath } from './setup-provider-auth';

describe('collectClaudeBinaryPath', () => {
  const trackTempRoot = trackTempRoots();
  const originalPath = process.env.PATH;
  const spies: { mockRestore(): void }[] = [];
  let confirm: ReturnType<typeof spyOn>;

  beforeEach(() => {
    confirm = spyOn(prompts, 'confirm').mockResolvedValue(true);
    spies.push(
      confirm,
      spyOn(prompts, 'note').mockImplementation(() => undefined),
      spyOn(prompts.log, 'warning').mockImplementation(() => undefined)
    );
  });

  afterEach(() => {
    for (const spy of spies.splice(0)) spy.mockRestore();
    process.env.PATH = originalPath;
  });

  function answerPath(path: string): void {
    spies.push(spyOn(prompts, 'text').mockResolvedValue(path));
  }

  /** Makes a temp folder the whole PATH and the installer's path empty, whatever this machine has. */
  function onlyOnPath(files: Record<string, string>): string {
    const dir = trackTempRoot(mkdtempSync(join(tmpdir(), 'archon-setup-claude-')));
    for (const [name, content] of Object.entries(files)) {
      writeFileSync(join(dir, name), content);
      chmodSync(join(dir, name), 0o755);
    }
    process.env.PATH = dir;
    const installPath = resolver.claudeInstallPath();
    spies.push(
      spyOn(resolver, 'pathKind').mockImplementation(path =>
        path === installPath ? 'missing' : classifyBinaryPath(path, () => undefined)
      )
    );
    return dir;
  }

  // Given the extensionless file, Bun starts the .cmd beside it: --version succeeds, but a run
  // whose arguments hold quotes, such as a JSON schema, is refused.
  it.skipIf(process.platform !== 'win32')(
    'offers none of the three files npm writes for a command on Windows',
    async () => {
      onlyOnPath({
        claude: '#!/bin/sh\nexit 0\n',
        'claude.cmd': '@echo off\r\n',
        'claude.ps1': 'exit 0\r\n',
      });
      answerPath('');

      expect(await collectClaudeBinaryPath()).toBeUndefined();
      expect(confirm).not.toHaveBeenCalled();
    }
  );

  it('does not offer a program that fails to start, but saves it when the user types it', async () => {
    const dir = onlyOnPath({ [resolver.CLAUDE_BINARY_NAME]: '#!/no/such/interpreter\n' });
    const broken = join(dir, resolver.CLAUDE_BINARY_NAME);
    expect(resolver.findInstalledClaude()?.path).toBe(broken);
    answerPath(broken);

    expect(await collectClaudeBinaryPath()).toBe(broken);
    expect(confirm).not.toHaveBeenCalled();
  });

  it('offers a found program that starts', async () => {
    // The running Bun answers --version.
    spies.push(
      spyOn(resolver, 'findInstalledClaude').mockReturnValue({
        path: process.execPath,
        source: 'path',
      })
    );

    expect(await collectClaudeBinaryPath()).toBe(process.execPath);
    expect(confirm).toHaveBeenCalledTimes(1);
  });
});
