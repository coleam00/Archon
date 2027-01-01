// @archon-test-isolated
// @archon-test-windows
/**
 * The Codex binary resolver on Windows: OpenAI's installer folder is found, and npm's
 * `codex.cmd` is refused. Mocks @archon/paths in binary mode like binary-resolver.test.ts,
 * so it runs in its own process.
 */
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from 'bun:test';
import { trackTempRoots } from '@archon/paths/test-utils';
import { ClassifiedProviderError } from '../shared/failure';
import { createMockLogger } from '../test/mocks/logger';

const mockLogger = createMockLogger();

const realPaths = await import('@archon/paths');
mock.module('@archon/paths', () => ({
  ...realPaths,
  createLogger: mock(() => mockLogger),
  BUNDLED_IS_BINARY: true,
  getArchonHome: mock(() => '/tmp/test-archon-home'),
}));

import * as resolver from './binary-resolver';

describe.skipIf(process.platform !== 'win32')('resolveCodexBinary on Windows (binary mode)', () => {
  const envKeys = ['CODEX_BIN_PATH', 'APPDATA', 'LOCALAPPDATA', 'PATH'] as const;
  const original = envKeys.map(key => [key, process.env[key]] as const);
  const trackTempRoot = trackTempRoots();
  let pathKindSpy: ReturnType<typeof spyOn> | undefined;
  let root: string;

  /** pathKind reporting a file for exactly `files`, so the machine's own installs never match. */
  function onlyFiles(...files: string[]): void {
    pathKindSpy = spyOn(resolver, 'pathKind').mockImplementation((path: string) =>
      files.includes(path) ? 'file' : 'missing'
    );
  }

  beforeEach(() => {
    root = trackTempRoot(mkdtempSync(join(tmpdir(), 'archon-codex-windows-')));
    delete process.env.CODEX_BIN_PATH;
    process.env.APPDATA = join(root, 'Roaming');
    process.env.LOCALAPPDATA = join(root, 'Local');
    process.env.PATH = '';
  });

  afterEach(() => {
    pathKindSpy?.mockRestore();
    for (const [key, value] of original) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  test("finds what OpenAI's installer creates, beside npm's codex.cmd and off PATH", async () => {
    const installed = `${root}\\Local\\Programs\\OpenAI\\Codex\\bin\\codex.exe`;
    onlyFiles(installed, `${root}\\Roaming\\npm\\codex.cmd`);

    expect(await resolver.resolveCodexBinaryWithSource()).toEqual({
      path: installed,
      source: 'autodetect',
    });
  });

  test.each(['in the npm folder', 'only on PATH'] as const)(
    'refuses a codex.cmd %s, naming it',
    async place => {
      const onPath = place === 'only on PATH';
      const shim = onPath ? join(root, 'codex.cmd') : `${root}\\Roaming\\npm\\codex.cmd`;
      if (onPath) {
        writeFileSync(shim, '@echo off\r\n');
        process.env.PATH = root;
      }
      onlyFiles(shim);

      const promise = resolver.resolveCodexBinaryWithSource();
      await expect(promise).rejects.toBeInstanceOf(ClassifiedProviderError);
      await expect(promise).rejects.toThrow(shim);
    }
  );
});
