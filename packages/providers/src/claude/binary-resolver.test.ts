/**
 * Tests for the Claude binary resolver in binary mode.
 *
 * Must run in its own bun test invocation because it mocks @archon/paths
 * with BUNDLED_IS_BINARY=true, which conflicts with other test files.
 */
import { describe, test, expect, mock, beforeEach, afterAll, afterEach, spyOn } from 'bun:test';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { chmodSync, mkdtempSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { trackTempRoots } from '@archon/paths/test-utils';
import { createMockLogger } from '../test/mocks/logger';
import { ClassifiedProviderError } from '../shared/failure';
import { classifyBinaryPath } from '../shared/binary-resolution';
import { diagnoseBinary } from '../shared/binary-diagnostics';

// Windows only permits symlink creation for an elevated process or with Developer
// Mode enabled, so the broken-symlink case below is a capability question, not a
// platform question. Probe by attempting the real operation: a
// `process.platform === 'win32'` guard would ALSO skip on the CI windows-latest
// runner, which CAN create symlinks and currently covers this test.
const canSymlink = (() => {
  // Cleaned up with a non-recursive unlink on a single path: a module-scope probe runs
  // before any test, so it cannot use trackTempRoots (which registers an afterEach), and
  // a recursive rmSync is what the cleanup-drift guard exists to refuse.
  const link = join(tmpdir(), `archon-symlink-probe-${process.pid}-${Date.now()}`);
  let created = false;
  try {
    symlinkSync(join(tmpdir(), 'archon-symlink-probe-target'), link);
    created = true;
    return true;
  } catch (error) {
    if (
      error !== null &&
      typeof error === 'object' &&
      'code' in error &&
      (error.code === 'EACCES' || error.code === 'EPERM')
    ) {
      return false;
    }
    throw error;
  } finally {
    if (created) {
      unlinkSync(link);
    }
  }
})();

const mockLogger = createMockLogger();

// Mock @archon/paths with BUNDLED_IS_BINARY = true (binary mode)
mock.module('@archon/paths', () => ({
  createLogger: mock(() => mockLogger),
  BUNDLED_IS_BINARY: true,
}));

import * as resolver from './binary-resolver';
import { CLAUDE_BINARY_NAME } from './binary-resolver';

async function rejectionMessage(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (error) {
    return (error as Error).message;
  }
  throw new Error('Expected promise to reject');
}

describe('resolveClaudeBinaryPath (binary mode)', () => {
  const originalEnv = process.env.CLAUDE_BIN_PATH;
  let pathKindSpy: ReturnType<typeof spyOn> | undefined;

  beforeEach(() => {
    delete process.env.CLAUDE_BIN_PATH;
    pathKindSpy?.mockRestore();
    pathKindSpy = undefined;
    mockLogger.info.mockClear();
  });

  afterAll(() => {
    if (originalEnv !== undefined) {
      process.env.CLAUDE_BIN_PATH = originalEnv;
    } else {
      delete process.env.CLAUDE_BIN_PATH;
    }
    pathKindSpy?.mockRestore();
  });

  test('uses CLAUDE_BIN_PATH env var when set and file exists', async () => {
    process.env.CLAUDE_BIN_PATH = '/usr/local/lib/node_modules/@anthropic-ai/claude-code/cli.js';
    pathKindSpy = spyOn(resolver, 'pathKind').mockReturnValue('file');

    const result = await resolver.resolveClaudeBinaryPath();
    expect(result).toBe('/usr/local/lib/node_modules/@anthropic-ai/claude-code/cli.js');
  });

  test('throws when CLAUDE_BIN_PATH is set but file does not exist', async () => {
    process.env.CLAUDE_BIN_PATH = '/nonexistent/cli.js';
    pathKindSpy = spyOn(resolver, 'pathKind').mockReturnValue('missing');

    expect(await rejectionMessage(resolver.resolveClaudeBinaryPath())).toBe(
      'CLAUDE_BIN_PATH is set to "/nonexistent/cli.js" but the file does not exist.\n' +
        'Please verify the path points to the Claude Code executable (native binary\n' +
        'from the curl/PowerShell installer, or cli.js from an npm global install).'
    );
  });

  test('names the autodetected binary when CLAUDE_BIN_PATH is stale without using it', async () => {
    const candidate = join(homedir(), '.local', 'bin', CLAUDE_BINARY_NAME);
    process.env.CLAUDE_BIN_PATH = '/stale/claude';
    pathKindSpy = spyOn(resolver, 'pathKind').mockImplementation((path: string) =>
      path === candidate ? 'file' : 'missing'
    );

    expect(await rejectionMessage(resolver.resolveClaudeBinaryPath())).toBe(
      'CLAUDE_BIN_PATH is set to "/stale/claude" but the file does not exist.\n' +
        'Please verify the path points to the Claude Code executable (native binary\n' +
        'from the curl/PowerShell installer, or cli.js from an npm global install).\n\n' +
        'A Claude Code binary was found at ' +
        candidate +
        '.\n' +
        'Update CLAUDE_BIN_PATH to that path, or remove CLAUDE_BIN_PATH to let Archon detect it.'
    );
    expect(mockLogger.info).not.toHaveBeenCalledWith(
      expect.objectContaining({ binaryPath: candidate }),
      'claude.binary_resolved'
    );
  });

  test('uses config claudeBinaryPath when file exists', async () => {
    pathKindSpy = spyOn(resolver, 'pathKind').mockReturnValue('file');

    const result = await resolver.resolveClaudeBinaryPath('/custom/claude/cli.js');
    expect(result).toBe('/custom/claude/cli.js');
    // Mislabeling this tier as 'env' ships green but makes doctor print
    // "via env" for a config-resolved path — the exact diagnostic #2263 added.
    expect(mockLogger.info).toHaveBeenCalledWith(
      { binaryPath: '/custom/claude/cli.js', source: 'config' },
      'claude.binary_resolved'
    );
  });

  test('throws when config claudeBinaryPath file does not exist', async () => {
    pathKindSpy = spyOn(resolver, 'pathKind').mockReturnValue('missing');

    expect(await rejectionMessage(resolver.resolveClaudeBinaryPath('/nonexistent/cli.js'))).toBe(
      'assistants.claude.claudeBinaryPath is set to "/nonexistent/cli.js" but the file does not exist.\n' +
        'Please verify the path points to the Claude Code executable (native binary\n' +
        'from the curl/PowerShell installer, or cli.js from an npm global install).'
    );
  });

  test('names the autodetected binary when claudeBinaryPath is stale without using it', async () => {
    const candidate = join(homedir(), '.local', 'bin', CLAUDE_BINARY_NAME);
    pathKindSpy = spyOn(resolver, 'pathKind').mockImplementation((path: string) =>
      path === candidate ? 'file' : 'missing'
    );

    expect(await rejectionMessage(resolver.resolveClaudeBinaryPath('/stale/config/claude'))).toBe(
      'assistants.claude.claudeBinaryPath is set to "/stale/config/claude" but the file does not exist.\n' +
        'Please verify the path points to the Claude Code executable (native binary\n' +
        'from the curl/PowerShell installer, or cli.js from an npm global install).\n\n' +
        'A Claude Code binary was found at ' +
        candidate +
        '.\n' +
        'Update assistants.claude.claudeBinaryPath to that path, or remove claudeBinaryPath to let Archon detect it.'
    );
    expect(mockLogger.info).not.toHaveBeenCalledWith(
      expect.objectContaining({ binaryPath: candidate }),
      'claude.binary_resolved'
    );
  });

  test('env var takes precedence over config path', async () => {
    process.env.CLAUDE_BIN_PATH = '/env/cli.js';
    pathKindSpy = spyOn(resolver, 'pathKind').mockReturnValue('file');

    const result = await resolver.resolveClaudeBinaryPath('/config/cli.js');
    expect(result).toBe('/env/cli.js');
  });

  test('autodetects native installer path when env and config are unset', async () => {
    // Mirror the implementation: use os.homedir() + node:path.join so the
    // expected path matches the platform's actual home dir and separator.
    const expected = join(homedir(), '.local', 'bin', CLAUDE_BINARY_NAME);
    pathKindSpy = spyOn(resolver, 'pathKind').mockImplementation((path: string) =>
      path === expected ? 'file' : 'missing'
    );

    const result = await resolver.resolveClaudeBinaryPath();
    expect(result).toBe(expected);
    // The source label is load-bearing for debug triage.
    expect(mockLogger.info).toHaveBeenCalledWith(
      { binaryPath: expected, source: 'autodetect' },
      'claude.binary_resolved'
    );
  });

  test('autodetect rejects a directory at the native installer path', async () => {
    // A directory at ~/.local/bin/claude indicates a broken install; the
    // resolver must NOT silently hand it to the SDK (which would ENOENT).
    // Expansion is deliberately limited to user-configured paths.
    pathKindSpy = spyOn(resolver, 'pathKind').mockReturnValue('directory');

    const promise = resolver.resolveClaudeBinaryPath();
    await expect(promise).rejects.toThrow('Claude Code not found');
  });

  test('env var takes precedence over autodetect when both would match', async () => {
    process.env.CLAUDE_BIN_PATH = '/custom/env/claude';
    pathKindSpy = spyOn(resolver, 'pathKind').mockReturnValue('file');

    const result = await resolver.resolveClaudeBinaryPath();
    expect(result).toBe('/custom/env/claude');
    expect(mockLogger.info).toHaveBeenCalledWith(
      { binaryPath: '/custom/env/claude', source: 'env' },
      'claude.binary_resolved'
    );
  });

  test('config takes precedence over autodetect when both would match', async () => {
    pathKindSpy = spyOn(resolver, 'pathKind').mockReturnValue('file');

    const result = await resolver.resolveClaudeBinaryPath('/custom/config/claude');
    expect(result).toBe('/custom/config/claude');
    expect(mockLogger.info).toHaveBeenCalledWith(
      { binaryPath: '/custom/config/claude', source: 'config' },
      'claude.binary_resolved'
    );
  });

  test('throws with install instructions when nothing is configured and autodetect misses', async () => {
    pathKindSpy = spyOn(resolver, 'pathKind').mockReturnValue('missing');

    const promise = resolver.resolveClaudeBinaryPath();
    await expect(promise).rejects.toThrow('Claude Code not found');
    // The provider reports this as `misconfigured` from the error's class, not its words.
    await expect(promise).rejects.toBeInstanceOf(ClassifiedProviderError);
    await expect(promise).rejects.toThrow('CLAUDE_BIN_PATH');
    // Native curl installer is Anthropic's primary recommendation.
    await expect(promise).rejects.toThrow('https://claude.ai/install.sh');
    // npm path is still documented as an alternative.
    await expect(promise).rejects.toThrow('npm install -g @anthropic-ai/claude-code');
    await expect(promise).rejects.toThrow('claudeBinaryPath');
  });

  // Directory expansion: the npm-distributed Claude Code package nests the
  // native binary inside a platform-specific directory
  // (`@anthropic-ai/claude-code-<platform>`). Users on Windows naturally
  // configure that directory as `claudeBinaryPath`; the resolver must
  // transparently expand it to the contained executable so the SDK's spawn
  // doesn't ENOENT on a directory.

  test('expands a configured directory to claude/claude.exe when the binary is present (config path)', async () => {
    const dir = '/opt/claude-code-package';
    const expectedFile = join(dir, CLAUDE_BINARY_NAME);
    pathKindSpy = spyOn(resolver, 'pathKind').mockImplementation((p: string) => {
      if (p === dir) return 'directory';
      if (p === expectedFile) return 'file';
      return 'missing';
    });

    const result = await resolver.resolveClaudeBinaryPath(dir);
    expect(result).toBe(expectedFile);
    expect(mockLogger.info).toHaveBeenCalledWith(
      { binaryPath: expectedFile, source: 'config' },
      'claude.binary_resolved'
    );
  });

  test('expands a configured directory passed via CLAUDE_BIN_PATH', async () => {
    const dir = '/opt/claude-code-package';
    const expectedFile = join(dir, CLAUDE_BINARY_NAME);
    process.env.CLAUDE_BIN_PATH = dir;
    pathKindSpy = spyOn(resolver, 'pathKind').mockImplementation((p: string) => {
      if (p === dir) return 'directory';
      if (p === expectedFile) return 'file';
      return 'missing';
    });

    const result = await resolver.resolveClaudeBinaryPath();
    expect(result).toBe(expectedFile);
    expect(mockLogger.info).toHaveBeenCalledWith(
      { binaryPath: expectedFile, source: 'env' },
      'claude.binary_resolved'
    );
  });

  test('throws a directory-specific error when config path is a directory missing the expected executable', async () => {
    const dir = '/some/empty/dir';
    pathKindSpy = spyOn(resolver, 'pathKind').mockImplementation((p: string) =>
      p === dir ? 'directory' : 'missing'
    );

    const promise = resolver.resolveClaudeBinaryPath(dir);
    await expect(promise).rejects.toThrow('assistants.claude.claudeBinaryPath');
    await expect(promise).rejects.toThrow('which is a directory');
    await expect(promise).rejects.toThrow(`does not contain ${CLAUDE_BINARY_NAME}`);
    await expect(promise).rejects.toBeInstanceOf(ClassifiedProviderError);
  });

  test('adds the autodetected binary to a configured-directory error without using it', async () => {
    const dir = '/some/empty/dir';
    const candidate = join(homedir(), '.local', 'bin', CLAUDE_BINARY_NAME);
    pathKindSpy = spyOn(resolver, 'pathKind').mockImplementation((path: string) => {
      if (path === dir) return 'directory';
      if (path === candidate) return 'file';
      return 'missing';
    });

    expect(await rejectionMessage(resolver.resolveClaudeBinaryPath(dir))).toBe(
      `assistants.claude.claudeBinaryPath is set to "${dir}", which is a directory, but it does not contain ${CLAUDE_BINARY_NAME}.\n` +
        'Please point this setting at the Claude Code executable itself (native binary\n' +
        'from the curl/PowerShell installer, or cli.js from an npm global install).\n\n' +
        'A Claude Code binary was found at ' +
        candidate +
        '.\n' +
        'Update assistants.claude.claudeBinaryPath to that path, or remove claudeBinaryPath to let Archon detect it.'
    );
    expect(mockLogger.info).not.toHaveBeenCalledWith(
      expect.objectContaining({ binaryPath: candidate }),
      'claude.binary_resolved'
    );
  });

  test('throws a directory-specific error when CLAUDE_BIN_PATH is a directory missing the expected executable', async () => {
    const dir = '/some/empty/dir';
    process.env.CLAUDE_BIN_PATH = dir;
    pathKindSpy = spyOn(resolver, 'pathKind').mockImplementation((p: string) =>
      p === dir ? 'directory' : 'missing'
    );

    const promise = resolver.resolveClaudeBinaryPath();
    await expect(promise).rejects.toThrow('CLAUDE_BIN_PATH');
    await expect(promise).rejects.toThrow('which is a directory');
  });
});

// An operator with Claude Code from Homebrew or an npm global install has it on PATH but
// not at the native installer path. These tests put a real file on a temp PATH and make
// the native installer path miss, whatever this machine has installed there.
describe('resolveClaudeBinaryWithSource PATH lookup (binary mode)', () => {
  const trackTempRoot = trackTempRoots();
  const originalEnv = process.env.CLAUDE_BIN_PATH;
  const originalPath = process.env.PATH;
  const nativePath = join(homedir(), '.local', 'bin', CLAUDE_BINARY_NAME);
  let pathKindSpy: ReturnType<typeof spyOn> | undefined;

  /** A temp PATH directory holding an executable `claude` script that prints a version. */
  function claudeOnPath(): string {
    const dir = trackTempRoot(mkdtempSync(join(tmpdir(), 'archon-claude-path-')));
    const binary = join(dir, CLAUDE_BINARY_NAME);
    writeFileSync(binary, '#!/bin/sh\necho "2.0.0 (Claude Code)"\n');
    chmodSync(binary, 0o755);
    process.env.PATH = dir;
    return binary;
  }

  function missNativePath(): void {
    pathKindSpy = spyOn(resolver, 'pathKind').mockImplementation((path: string) =>
      path === nativePath ? 'missing' : classifyBinaryPath(path, () => undefined)
    );
  }

  beforeEach(() => {
    delete process.env.CLAUDE_BIN_PATH;
    mockLogger.info.mockClear();
  });

  afterEach(() => {
    pathKindSpy?.mockRestore();
    pathKindSpy = undefined;
    process.env.PATH = originalPath;
    if (originalEnv !== undefined) process.env.CLAUDE_BIN_PATH = originalEnv;
    else delete process.env.CLAUDE_BIN_PATH;
  });

  test('finds claude on PATH when nothing is pinned and the native installer path is empty', async () => {
    const binary = claudeOnPath();
    missNativePath();

    expect(await resolver.resolveClaudeBinaryWithSource()).toEqual({
      path: binary,
      source: 'path',
    });
  });

  test('the native installer path wins over PATH', async () => {
    claudeOnPath();
    pathKindSpy = spyOn(resolver, 'pathKind').mockImplementation((path: string) =>
      path === nativePath ? 'file' : classifyBinaryPath(path, () => undefined)
    );

    expect(await resolver.resolveClaudeBinaryWithSource()).toEqual({
      path: nativePath,
      source: 'autodetect',
    });
  });

  test('a config pin wins over PATH', async () => {
    // Two temp claudes: the first is the pinned one, the second is the one left on PATH.
    const pinned = claudeOnPath();
    claudeOnPath();
    missNativePath();

    expect(await resolver.resolveClaudeBinaryWithSource(pinned)).toEqual({
      path: pinned,
      source: 'config',
    });
  });

  test('a PATH entry that is not a file is not used', async () => {
    claudeOnPath();
    pathKindSpy = spyOn(resolver, 'pathKind').mockReturnValue('directory');

    await expect(resolver.resolveClaudeBinaryWithSource()).rejects.toThrow('Claude Code not found');
  });

  test('names the PATH binary when a config pin is stale, without using it', async () => {
    const binary = claudeOnPath();
    missNativePath();

    expect(await rejectionMessage(resolver.resolveClaudeBinaryPath('/stale/claude'))).toContain(
      `A Claude Code binary was found at ${binary}.`
    );
  });

  // `archon doctor` runs the Claude provider's diagnose hook, which is exactly this call.
  test.skipIf(process.platform === 'win32')(
    'doctor passes for a claude found only on PATH',
    async () => {
      const binary = claudeOnPath();
      missNativePath();

      const result = await diagnoseBinary(
        'claude-binary',
        'Claude binary',
        () => resolver.resolveClaudeBinaryWithSource(),
        new AbortController().signal
      );
      expect(result.checks).toEqual([
        expect.objectContaining({
          status: 'ok',
          message: `${binary} (via path, spawns OK)`,
        }),
      ]);
    }
  );

  test("doctor fails with the resolver's install instructions when nothing resolves", async () => {
    process.env.PATH = join(tmpdir(), 'archon-no-such-dir');
    missNativePath();

    const result = await diagnoseBinary(
      'claude-binary',
      'Claude binary',
      () => resolver.resolveClaudeBinaryWithSource(),
      new AbortController().signal
    );
    expect(result.checks).toHaveLength(1);
    expect(result.checks[0]?.status).toBe('fail');
    expect(result.checks[0]?.message).toContain('Claude Code not found');
    expect(result.checks[0]?.message).toContain('https://claude.ai/install.sh');
  });
});

describe('pathKind', () => {
  const trackTempRoot = trackTempRoots();

  test('returns "file" for a real file', async () => {
    const { mkdtempSync, writeFileSync, rmSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const dir = mkdtempSync(join(tmpdir(), 'archon-pathkind-'));
    const file = join(dir, 'a-file');
    try {
      writeFileSync(file, 'hello');
      expect(resolver.pathKind(file)).toBe('file');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('returns "directory" for a real directory', async () => {
    const { mkdtempSync, rmSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const dir = mkdtempSync(join(tmpdir(), 'archon-pathkind-'));
    try {
      expect(resolver.pathKind(dir)).toBe('directory');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('returns "missing" for nonexistent paths', () => {
    expect(resolver.pathKind('/definitely/does/not/exist/anywhere/12345')).toBe('missing');
  });

  test.skipIf(!canSymlink)('returns "missing" for a broken symlink without throwing', () => {
    // statSync follows symlinks by default — broken targets raise ENOENT,
    // which must be caught and reported as 'missing' so the resolver's
    // "file does not exist" path fires instead of an uncaught exception.
    const dir = trackTempRoot(mkdtempSync(join(tmpdir(), 'archon-pathkind-')));
    const link = join(dir, 'broken-link');
    symlinkSync(join(dir, 'nonexistent-target'), link);
    expect(resolver.pathKind(link)).toBe('missing');
  });
});
