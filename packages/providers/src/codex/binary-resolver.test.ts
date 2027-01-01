/**
 * Tests for the Codex binary resolver in binary mode.
 *
 * Must run in its own bun test invocation because it mocks @archon/paths
 * with BUNDLED_IS_BINARY=true, which conflicts with other test files.
 */
import { chmodSync, mkdtempSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { describe, test, expect, mock, beforeEach, afterAll, afterEach, spyOn } from 'bun:test';
import { trackTempRoots } from '@archon/paths/test-utils';
import { createMockLogger } from '../test/mocks/logger';
import { ClassifiedProviderError } from '../shared/failure';

const mockLogger = createMockLogger();

// The real home resolution, captured before the mock replaces the module.
const { getArchonHome } = await import('@archon/paths');

// Mock @archon/paths with BUNDLED_IS_BINARY = true (binary mode). The home resolves for real
// against the env each test sets, so the vendor tier is tested through getArchonHome.
mock.module('@archon/paths', () => ({
  createLogger: mock(() => mockLogger),
  BUNDLED_IS_BINARY: true,
  getArchonHome,
}));

import * as resolver from './binary-resolver';

const CODEX_BINARY_NAME = process.platform === 'win32' ? 'codex.exe' : 'codex';
const VENDOR_BINARY_PATH = join(
  resolve('/tmp/test-archon-home'),
  'vendor',
  'codex',
  CODEX_BINARY_NAME
);
// Where OpenAI's installer puts Codex. Windows reads it from LOCALAPPDATA, set per test.
const LOCAL_APP_DATA = resolve('/tmp/test-local-app-data');
const FIRST_AUTODETECT_PATH =
  process.platform === 'win32'
    ? join(LOCAL_APP_DATA, 'Programs', 'OpenAI', 'Codex', 'bin', 'codex.exe')
    : join(homedir(), '.local', 'bin', 'codex');

async function rejectionMessage(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (error) {
    return (error as Error).message;
  }
  throw new Error('Expected promise to reject');
}

describe('resolveCodexBinaryPath (binary mode)', () => {
  const originalEnv = process.env.CODEX_BIN_PATH;
  const originalHome = process.env.ARCHON_HOME;
  const originalPath = process.env.PATH;
  const originalLocalAppData = process.env.LOCALAPPDATA;
  const trackTempRoot = trackTempRoots();
  let pathKindSpy: ReturnType<typeof spyOn> | undefined;

  beforeEach(() => {
    delete process.env.CODEX_BIN_PATH;
    process.env.ARCHON_HOME = '/tmp/test-archon-home';
    process.env.ARCHON_INSTALL_HOME = '';
    process.env.LOCALAPPDATA = LOCAL_APP_DATA;
    pathKindSpy?.mockRestore();
    pathKindSpy = undefined;
  });

  afterEach(() => {
    // Unset stays distinct from set: assigning undefined would store the string "undefined".
    if (originalPath === undefined) delete process.env.PATH;
    else process.env.PATH = originalPath;
    if (originalLocalAppData === undefined) delete process.env.LOCALAPPDATA;
    else process.env.LOCALAPPDATA = originalLocalAppData;
  });

  afterAll(() => {
    if (originalEnv !== undefined) {
      process.env.CODEX_BIN_PATH = originalEnv;
    } else {
      delete process.env.CODEX_BIN_PATH;
    }
    process.env.ARCHON_HOME = originalHome;
    process.env.ARCHON_INSTALL_HOME = '';
    pathKindSpy?.mockRestore();
  });

  // Pin precedence, expansion and refusal are the shared resolver's, covered in
  // claude/binary-resolver.test.ts. These cases cover what Codex adds: its pin
  // labels, its binary name, the vendor tier and its autodetect probes.
  test.each([
    ['CODEX_BIN_PATH', true],
    ['assistants.codex.codexBinaryPath', false],
  ] as const)(
    'a stale %s is refused, naming the vendor binary before autodetect',
    async (sourceLabel, usesEnv) => {
      const stalePath = '/stale/codex';
      if (usesEnv) process.env.CODEX_BIN_PATH = stalePath;
      pathKindSpy = spyOn(resolver, 'pathKind').mockImplementation((path: string) =>
        path === VENDOR_BINARY_PATH || path === FIRST_AUTODETECT_PATH ? 'file' : 'missing'
      );

      const message = await rejectionMessage(
        resolver.resolveCodexBinaryPath(usesEnv ? undefined : stalePath)
      );
      expect(message).toContain(sourceLabel);
      expect(message).toContain(`A Codex binary was found at ${VENDOR_BINARY_PATH}.`);
    }
  );

  test('skips directory candidates when diagnosing a stale pin', async () => {
    const stalePath = '/stale/config/codex';
    pathKindSpy = spyOn(resolver, 'pathKind').mockImplementation((path: string) => {
      if (path === VENDOR_BINARY_PATH) return 'directory';
      if (path === FIRST_AUTODETECT_PATH) return 'file';
      return 'missing';
    });

    expect(await rejectionMessage(resolver.resolveCodexBinaryPath(stalePath))).toContain(
      `A Codex binary was found at ${FIRST_AUTODETECT_PATH}.`
    );
  });

  test('expands a configured directory to the contained Codex executable', async () => {
    const directory = '/opt/codex-package';
    const expected = join(directory, CODEX_BINARY_NAME);
    pathKindSpy = spyOn(resolver, 'pathKind').mockImplementation((path: string) => {
      if (path === directory) return 'directory';
      if (path === expected) return 'file';
      return 'missing';
    });

    expect(await resolver.resolveCodexBinaryWithSource(directory)).toEqual({
      path: expected,
      source: 'config',
    });
  });

  const autodetected = [
    `${homedir()}/.npm-global/bin/codex`,
    '/usr/local/bin/codex',
    // Codex's standalone installer links the binary here.
    join(homedir(), '.local', 'bin', 'codex'),
    // Only probed on darwin-arm64.
    ...(process.platform === 'darwin' && process.arch === 'arm64'
      ? ['/opt/homebrew/bin/codex']
      : []),
  ];
  test.skipIf(process.platform === 'win32').each(autodetected)('autodetects %s', async path => {
    pathKindSpy = spyOn(resolver, 'pathKind').mockImplementation((candidate: string) =>
      candidate === path ? 'file' : 'missing'
    );
    expect(await resolver.resolveCodexBinaryWithSource()).toEqual({ path, source: 'autodetect' });
  });

  test('the vendor directory wins over autodetect', async () => {
    pathKindSpy = spyOn(resolver, 'pathKind').mockImplementation((path: string) =>
      path === VENDOR_BINARY_PATH || path === FIRST_AUTODETECT_PATH ? 'file' : 'missing'
    );
    expect(await resolver.resolveCodexBinaryWithSource()).toEqual({
      path: VENDOR_BINARY_PATH,
      source: 'vendor',
    });
  });

  // A Codex provider process serving an agent node has ARCHON_HOME blank and the install's
  // home carried in ARCHON_INSTALL_HOME: its vendor binary must still resolve there.
  test("finds the vendor binary under the install's home carried for an agent node", async () => {
    process.env.ARCHON_HOME = '';
    process.env.ARCHON_INSTALL_HOME = '/tmp/test-archon-home';
    pathKindSpy = spyOn(resolver, 'pathKind').mockImplementation((path: string) =>
      path === VENDOR_BINARY_PATH ? 'file' : 'missing'
    );
    expect(await resolver.resolveCodexBinaryWithSource()).toEqual({
      path: VENDOR_BINARY_PATH,
      source: 'vendor',
    });
  });

  test('throws with install instructions when binary not found anywhere', async () => {
    // Env unset, config unset, vendor dir empty, every autodetect path missing.
    pathKindSpy = spyOn(resolver, 'pathKind').mockReturnValue('missing');

    const promise = resolver.resolveCodexBinaryPath();
    await expect(promise).rejects.toThrow('Codex CLI binary not found');
    // The provider reports this as `misconfigured` from the error's class, not its words.
    await expect(promise).rejects.toBeInstanceOf(ClassifiedProviderError);
  });

  test('does not resolve lower-tier directories as binaries', async () => {
    pathKindSpy = spyOn(resolver, 'pathKind').mockReturnValue('directory');

    await expect(resolver.resolveCodexBinaryPath()).rejects.toThrow('Codex CLI binary not found');
  });

  // An operator who installed Codex with an npm prefix the probes do not list, or put a
  // release binary on PATH themselves, has it on PATH only. These tests put a real file on
  // a temp PATH and make every fixed path miss, whatever this machine has installed there.
  /** A temp PATH directory holding an executable `codex`; PATH holds nothing else. */
  function codexOnPath(): string {
    const dir = trackTempRoot(mkdtempSync(join(tmpdir(), 'archon-codex-path-')));
    const binary = join(dir, CODEX_BINARY_NAME);
    writeFileSync(binary, '#!/bin/sh\n');
    chmodSync(binary, 0o755);
    process.env.PATH = dir;
    return binary;
  }

  /** pathKind reporting a file for exactly `files`, so the machine's own installs never match. */
  function onlyFiles(...files: string[]): void {
    pathKindSpy = spyOn(resolver, 'pathKind').mockImplementation((path: string) =>
      files.includes(path) ? 'file' : 'missing'
    );
  }

  test('finds codex on PATH when nothing is pinned and no fixed path has it', async () => {
    const binary = codexOnPath();
    onlyFiles(binary);

    expect(await resolver.resolveCodexBinaryWithSource()).toEqual({
      path: binary,
      source: 'path',
    });
  });

  test('an autodetect path wins over PATH', async () => {
    const binary = codexOnPath();
    onlyFiles(binary, FIRST_AUTODETECT_PATH);

    expect(await resolver.resolveCodexBinaryWithSource()).toEqual({
      path: FIRST_AUTODETECT_PATH,
      source: 'autodetect',
    });
  });

  // Windows has its own case in binary-resolver.windows.test.ts.
  test.skipIf(process.platform === 'win32')(
    "the file OpenAI's installer creates wins over an npm install",
    async () => {
      onlyFiles(
        FIRST_AUTODETECT_PATH,
        join(homedir(), '.npm-global', 'bin', 'codex'),
        '/opt/homebrew/bin/codex',
        '/usr/local/bin/codex'
      );

      expect(await resolver.resolveCodexBinaryWithSource()).toEqual({
        path: FIRST_AUTODETECT_PATH,
        source: 'autodetect',
      });
    }
  );

  test('the vendor binary wins over PATH', async () => {
    const binary = codexOnPath();
    onlyFiles(binary, VENDOR_BINARY_PATH);

    expect(await resolver.resolveCodexBinaryWithSource()).toEqual({
      path: VENDOR_BINARY_PATH,
      source: 'vendor',
    });
  });

  test('a valid CODEX_BIN_PATH pin wins over PATH', async () => {
    const binary = codexOnPath();
    const pinned = '/pinned/env/codex';
    process.env.CODEX_BIN_PATH = pinned;
    onlyFiles(binary, pinned);

    expect(await resolver.resolveCodexBinaryWithSource()).toEqual({
      path: pinned,
      source: 'env',
    });
  });

  test('a valid config pin wins over PATH', async () => {
    const binary = codexOnPath();
    const pinned = '/pinned/config/codex';
    onlyFiles(binary, pinned);

    expect(await resolver.resolveCodexBinaryWithSource(pinned)).toEqual({
      path: pinned,
      source: 'config',
    });
  });

  test.each(['missing', 'directory'] as const)(
    'a PATH hit that pathKind classifies as %s is not used',
    async kind => {
      const binary = codexOnPath();
      pathKindSpy = spyOn(resolver, 'pathKind').mockImplementation((path: string) =>
        path === binary ? kind : 'missing'
      );

      await expect(resolver.resolveCodexBinaryWithSource()).rejects.toBeInstanceOf(
        ClassifiedProviderError
      );
    }
  );
});
