// @archon-test-windows
import { afterEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { registerSecret } from '@archon/paths/credential-redaction';
import { trackTempRoots } from '@archon/paths/test-utils';
import { GitFailure } from './errors';
import { execFileAsync, execFileBytes, resolveBashPath } from './exec';

const trackTempRoot = trackTempRoots();

describe('resolveBashPath -- platform-aware bash binary resolution (#1326)', () => {
  const originalEnv = process.env.ARCHON_BASH_PATH;

  afterEach(() => {
    if (originalEnv === undefined) {
      delete process.env.ARCHON_BASH_PATH;
    } else {
      process.env.ARCHON_BASH_PATH = originalEnv;
    }
  });

  it('returns the platform default when ARCHON_BASH_PATH is unset', () => {
    delete process.env.ARCHON_BASH_PATH;
    const result = resolveBashPath();
    if (process.platform === 'win32') {
      // Multi-candidate scan: first existing Git-Bash location, or the
      // canonical Program Files default when none exist.
      expect(result.endsWith('\\bash.exe')).toBe(true);
    } else {
      expect(result).toBe('bash');
    }
  });

  it('returns the ARCHON_BASH_PATH override when the path exists', () => {
    // process.execPath is the test runner binary — always exists, cross-platform.
    process.env.ARCHON_BASH_PATH = process.execPath;
    expect(resolveBashPath()).toBe(process.execPath);
  });

  it('throws with an actionable message when ARCHON_BASH_PATH points to a non-existent path', () => {
    process.env.ARCHON_BASH_PATH = '/definitely/does/not/exist/bash';
    expect(() => resolveBashPath()).toThrow(
      /ARCHON_BASH_PATH points to a path that does not exist/
    );
  });

  it('error message includes both the bad path and the Git Bash hint', () => {
    process.env.ARCHON_BASH_PATH = '/definitely/does/not/exist/bash';
    try {
      resolveBashPath();
      expect.unreachable('should have thrown');
    } catch (e) {
      const msg = (e as Error).message;
      expect(msg).toContain('/definitely/does/not/exist/bash');
      expect(msg).toContain('LOCALAPPDATA');
    }
  });
});

describe('execFileAsync stdin delivery', () => {
  const read = 'const b = require("node:fs").readFileSync(0); process.stdout.write(b)';

  it('delivers exact UTF-8 and closes even empty input', async () => {
    for (const input of ["€\nquote' \\ $()`\n\n", '']) {
      expect(await execFileAsync(process.execPath, ['-e', read], { input })).toEqual({
        stdout: input,
        stderr: '',
      });
    }
  });

  it('leaves stdin open when input is absent', async () => {
    await expect(
      execFileAsync(process.execPath, ['-e', read], { timeout: 200 })
    ).rejects.toMatchObject({ killed: true, code: null });
  });

  it('preserves process errors when the child exits before consuming input', async () => {
    const input = '€'.repeat(1_000_000);
    await expect(
      execFileAsync(process.execPath, ['-e', 'process.stderr.write("failed"); process.exit(7)'], {
        input,
      })
    ).rejects.toMatchObject({ code: 7, stderr: 'failed' });
    await expect(execFileAsync('/nonexistent/archon-command', [], { input })).rejects.toMatchObject(
      { code: 'ENOENT' }
    );
    await expect(
      execFileAsync(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
        input,
        timeout: 200,
      })
    ).rejects.toMatchObject({ killed: true, code: null });
  });
});

describe('execFileAsync git failures', () => {
  it('masks a registered token the failed command and its output repeat', async () => {
    // Not in the env, not URL userinfo and not a per-call credential: only registration masks it.
    const token = 'registered-git-token-0123456789';
    registerSecret(token);
    const cwd = trackTempRoot(mkdtempSync(join(tmpdir(), 'archon-git-redaction-')));
    const failure = await execFileAsync('git', ['rev-parse', '--verify', `${token}^{commit}`], {
      cwd,
    }).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(Error);
    const shown = Bun.inspect(failure, { depth: 10 });
    expect(shown.includes(token)).toBe(false);
    expect(shown).toContain('[REDACTED]');
  });

  // Each command fails locally, in a directory that is no repository, without any network.
  const VERIFY = ['rev-parse', '--verify', 'HEAD'];
  const failing = (args: string[], env?: NodeJS.ProcessEnv) =>
    execFileAsync('git', args, {
      cwd: trackTempRoot(mkdtempSync(join(tmpdir(), 'archon-git-redaction-'))),
      env,
    }).catch((error: unknown) => Bun.inspect(error, { depth: 10 }));

  it('masks a URL password holding a `/` after a port-like first segment', async () => {
    const shown = await failing([
      '-c',
      'remote.x.url=https://user:12/pw-secret@git.example/a',
      ...VERIFY,
    ]);
    expect(shown).not.toContain('pw-secret');
  });

  it('masks a known address and its password echoed apart from it', async () => {
    // The address is an argument; its password reaches only stderr, through an alias.
    const shown = await failing(
      ['-c', 'remote.x.url=https://user:se/cr@et@git.example/acme/app', 'leak'],
      {
        ...process.env,
        GIT_CONFIG_COUNT: '1',
        GIT_CONFIG_KEY_0: 'alias.leak',
        GIT_CONFIG_VALUE_0: '!echo "reached se/cr@et" >&2; exit 1',
      }
    );
    expect(shown).toContain('reached');
    expect(shown).not.toContain('se/cr@et');
  });

  it('reads a URL in the output before a secret equal to its scheme is replaced', async () => {
    process.env.ORDER_TEST_TOKEN = 'https';
    try {
      // The URL reaches stderr only through the environment, so no argument names it.
      const shown = await failing(['leak'], {
        ...process.env,
        LEAK_URL: 'https://user:p/w-secret@git.example/acme/app',
        GIT_CONFIG_COUNT: '1',
        GIT_CONFIG_KEY_0: 'alias.leak',
        GIT_CONFIG_VALUE_0: '!echo "$LEAK_URL" >&2; exit 1',
      });
      expect(shown).toContain('git.example');
      expect(shown).not.toContain('w-secret');
    } finally {
      delete process.env.ORDER_TEST_TOKEN;
    }
  });
});

describe('execFileBytes', () => {
  it('returns git output byte for byte, and a failure with stderr as text', async () => {
    const repo = trackTempRoot(mkdtempSync(join(tmpdir(), 'archon-git-bytes-')));
    await execFileAsync('git', ['init', '-q', repo]);
    // Bytes that are not valid UTF-8: a text decode would replace them.
    const bytes = Buffer.from([0xff, 0xfe, 0x00, 0x80, 0x0a, 0xc3]);
    writeFileSync(join(repo, 'blob.bin'), bytes);
    const { stdout: oid } = await execFileAsync('git', [
      '-C',
      repo,
      'hash-object',
      '-w',
      'blob.bin',
    ]);
    const { stdout } = await execFileBytes('git', ['-C', repo, 'cat-file', 'blob', oid.trim()]);
    expect(stdout.equals(bytes)).toBe(true);

    const failure = await execFileBytes('git', ['-C', repo, 'cat-file', 'blob', 'nope']).catch(
      (error: unknown) => error
    );
    expect(failure).toBeInstanceOf(GitFailure);
    expect((failure as GitFailure).code).toBe(128);
    expect(typeof (failure as GitFailure).stderr).toBe('string');
    expect((failure as GitFailure).message).toContain('nope');
  });
});
