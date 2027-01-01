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
import { ClaudeProvider } from './provider';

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
  const nativePath = join(homedir(), '.local', 'bin', CLAUDE_BINARY_NAME);
  let pathKindSpy: ReturnType<typeof spyOn> | undefined;
  /** Classifies each listed path as given and every other path as missing. */
  const kinds = (byPath: Record<string, resolver.PathKind>): void => {
    pathKindSpy = spyOn(resolver, 'pathKind').mockImplementation(
      (path: string) => byPath[path] ?? 'missing'
    );
  };

  beforeEach(() => {
    delete process.env.CLAUDE_BIN_PATH;
    pathKindSpy?.mockRestore();
    pathKindSpy = undefined;
  });

  afterAll(() => {
    if (originalEnv !== undefined) {
      process.env.CLAUDE_BIN_PATH = originalEnv;
    } else {
      delete process.env.CLAUDE_BIN_PATH;
    }
    pathKindSpy?.mockRestore();
  });

  // The source label is what doctor prints as "via <source>" (#2263).
  test('CLAUDE_BIN_PATH wins over config, and config wins over autodetect', async () => {
    pathKindSpy = spyOn(resolver, 'pathKind').mockReturnValue('file');
    process.env.CLAUDE_BIN_PATH = '/env/cli.js';
    expect(await resolver.resolveClaudeBinaryWithSource('/config/cli.js')).toEqual({
      path: '/env/cli.js',
      source: 'env',
    });
    delete process.env.CLAUDE_BIN_PATH;
    expect(await resolver.resolveClaudeBinaryWithSource('/config/cli.js')).toEqual({
      path: '/config/cli.js',
      source: 'config',
    });
  });

  test('autodetects the native installer path when env and config are unset', async () => {
    kinds({ [nativePath]: 'file' });
    expect(await resolver.resolveClaudeBinaryWithSource()).toEqual({
      path: nativePath,
      source: 'autodetect',
    });
  });

  test('a missing pin is refused, naming an autodetected binary without using it', async () => {
    kinds({});
    process.env.CLAUDE_BIN_PATH = '/nonexistent/cli.js';
    expect(await rejectionMessage(resolver.resolveClaudeBinaryPath())).toContain('CLAUDE_BIN_PATH');
    kinds({ [nativePath]: 'file' });
    expect(await rejectionMessage(resolver.resolveClaudeBinaryPath())).toContain(
      `A Claude Code binary was found at ${nativePath}.`
    );
    delete process.env.CLAUDE_BIN_PATH;
    expect(await rejectionMessage(resolver.resolveClaudeBinaryPath('/stale/claude'))).toContain(
      'assistants.claude.claudeBinaryPath'
    );
  });

  test('a classified error with install instructions when nothing is configured and autodetect misses', async () => {
    kinds({});
    const promise = resolver.resolveClaudeBinaryPath();
    // The provider reports this as `misconfigured` from the error's class, not its words.
    await expect(promise).rejects.toBeInstanceOf(ClassifiedProviderError);
    await expect(promise).rejects.toThrow('Claude Code not found');
  });

  // The file exists, so only its being a batch file can refuse it.
  test.each(['/npm/claude.cmd', '/npm/CLAUDE.BAT'])('a pin to %s is refused', async path => {
    kinds({ [path]: 'file' });
    await expect(resolver.resolveClaudeBinaryPath(path)).rejects.toBeInstanceOf(
      ClassifiedProviderError
    );
    process.env.CLAUDE_BIN_PATH = path;
    await expect(resolver.resolveClaudeBinaryPath()).rejects.toBeInstanceOf(
      ClassifiedProviderError
    );
  });

  // The npm-distributed package nests the native binary inside a platform-specific
  // directory, which Windows users naturally configure; the resolver expands it so the
  // SDK's spawn does not ENOENT on a directory.
  test.each([
    { source: 'config', set: (dir: string) => dir },
    {
      source: 'env',
      set: (dir: string) => {
        process.env.CLAUDE_BIN_PATH = dir;
        return undefined;
      },
    },
  ] as const)(
    'expands a configured directory to the contained binary ($source)',
    async ({ source, set }) => {
      const dir = '/opt/claude-code-package';
      const binary = join(dir, CLAUDE_BINARY_NAME);
      kinds({ [dir]: 'directory', [binary]: 'file' });
      expect(await resolver.resolveClaudeBinaryWithSource(set(dir))).toEqual({
        path: binary,
        source,
      });
    }
  );

  test('a configured directory without the binary is refused, naming an autodetected one', async () => {
    const dir = '/some/empty/dir';
    kinds({ [dir]: 'directory' });
    const promise = resolver.resolveClaudeBinaryPath(dir);
    await expect(promise).rejects.toBeInstanceOf(ClassifiedProviderError);
    await expect(promise).rejects.toThrow('which is a directory');
    kinds({ [dir]: 'directory', [nativePath]: 'file' });
    expect(await rejectionMessage(resolver.resolveClaudeBinaryPath(dir))).toContain(
      `A Claude Code binary was found at ${nativePath}.`
    );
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
    writeFileSync(binary, '#!/bin/sh\necho "2.1.354 (Claude Code)"\n');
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
  const doctor = () =>
    new ClaudeProvider().diagnose({ assistantConfig: {}, signal: new AbortController().signal });

  test.skipIf(process.platform === 'win32')(
    'doctor passes for a claude found only on PATH',
    async () => {
      const binary = claudeOnPath();
      missNativePath();

      expect((await doctor()).checks).toEqual([
        expect.objectContaining({
          status: 'ok',
          message: `${binary} (via path): Claude Code 2.1.354`,
        }),
      ]);
    }
  );

  test("doctor fails with the resolver's install instructions when nothing resolves", async () => {
    process.env.PATH = join(tmpdir(), 'archon-no-such-dir');
    missNativePath();

    const result = await doctor();
    expect(result.checks).toHaveLength(1);
    expect(result.checks[0]?.status).toBe('fail');
    expect(result.checks[0]?.message).toContain('Claude Code not found');
    expect(result.checks[0]?.message).toContain('https://claude.ai/install.sh');
  });
});

describe('pathKind', () => {
  const trackTempRoot = trackTempRoots();

  test('classifies a file, a directory and a missing path', () => {
    const dir = trackTempRoot(mkdtempSync(join(tmpdir(), 'archon-pathkind-')));
    const file = join(dir, 'a-file');
    writeFileSync(file, 'hello');
    expect(resolver.pathKind(file)).toBe('file');
    expect(resolver.pathKind(dir)).toBe('directory');
    expect(resolver.pathKind(join(dir, 'nope'))).toBe('missing');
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
