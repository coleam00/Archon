import { afterAll, beforeEach, describe, expect, mock, test } from 'bun:test';
import { chmod, mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { trackTempRoots } from '@archon/paths/test-utils';

// The launcher is faked: what the hand-off passes it is the subject, not the spawn itself.
const launched: { program: readonly string[]; args: readonly string[] }[] = [];
let launchFails = false;
const realRunJobEscape = await import('./run-job-escape');
mock.module('./run-job-escape', () => ({
  ...realRunJobEscape,
  startTriggerExecutor: async (
    launch: { args: readonly string[] },
    program: readonly [string, ...string[]]
  ) => {
    launched.push({ program, args: launch.args });
    if (launchFails) throw new Error('spawn failed');
    return 1;
  },
}));
const logged: { level: string; fields: unknown }[] = [];
const realPaths = await import('@archon/paths');
mock.module('@archon/paths', () => ({
  ...realPaths,
  createLogger: () => ({
    debug: () => undefined,
    info: () => undefined,
    warn: (fields: unknown) => logged.push({ level: 'warn', fields }),
    error: (fields: unknown) => logged.push({ level: 'error', fields }),
  }),
}));
const { handOffToInstalledEngine } = await import('./workflow-host');
const { loadEngine } = await import('./engine-fingerprint');
const { cliProgramArguments } = await import('./cli-program-arguments');

const track = trackTempRoots();
const testOnPosixHost = test.skipIf(process.platform === 'win32');
const saved = { home: process.env.ARCHON_HOME, path: process.env.PATH };
afterAll(() => {
  for (const [key, value] of [
    ['ARCHON_HOME', saved.home],
    ['PATH', saved.path],
  ] as const)
    if (value === undefined) Reflect.deleteProperty(process.env, key);
    else process.env[key] = value;
});

async function scratch(): Promise<string> {
  return realpath(track(await mkdtemp(join(tmpdir(), 'archon-hand-off-'))));
}

/** A stand-in executable: a script, never a copied system binary. */
async function stub(path: string): Promise<string> {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, '#!/bin/sh\nexit 0\n');
  await chmod(path, 0o755);
  return path;
}

beforeEach(async () => {
  launched.length = 0;
  logged.length = 0;
  launchFails = false;
  // An empty home: no trigger files, so the hand-off drains only the hosts it is given.
  process.env.ARCHON_HOME = await scratch();
});

describe('handOffToInstalledEngine', () => {
  testOnPosixHost(
    'after a Homebrew upgrade, drains through the prefix link, not the deleted versioned file',
    async () => {
      const root = await scratch();
      const loadedFile = await stub(join(root, 'Cellar', 'archon', '1.0', 'bin', 'archon'));
      const link = join(root, 'bin', 'archon');
      await mkdir(join(root, 'bin'));
      await symlink(loadedFile, link);
      // Another archon first on PATH must not be the one the hand-off runs.
      const elsewhere = await stub(join(await scratch(), 'archon'));
      process.env.PATH = `${dirname(elsewhere)}:${saved.path ?? ''}`;

      const engine = loadEngine(loadedFile, true);
      // The upgrade installs 2.0, repoints the link and deletes the loaded file.
      const installedFile = await stub(join(root, 'Cellar', 'archon', '2.0', 'bin', 'archon'));
      await rm(link);
      await symlink(installedFile, link);
      await rm(loadedFile);
      expect(engine.changed()).toBe(true);

      await handOffToInstalledEngine('run', ['host'], undefined, engine);

      expect(launched).toEqual([{ program: [link], args: ['trigger', 'drain', '--host', 'host'] }]);
      expect(await realpath(link)).toBe(installedFile);
    }
  );

  testOnPosixHost('a real-file binary drains through the file it loaded', async () => {
    const file = await stub(join(await scratch(), '.archon', 'bin', 'archon'));
    await handOffToInstalledEngine('run', ['host'], undefined, loadEngine(file, true));
    expect(launched.map(launch => launch.program)).toEqual([[file]]);
  });

  test('a source install drains through the runtime and cli.ts it runs', async () => {
    await handOffToInstalledEngine('run', ['host'], undefined, loadEngine(process.execPath, false));
    expect(launched).toEqual([
      { program: cliProgramArguments(), args: ['trigger', 'drain', '--host', 'host'] },
    ]);
    expect(launched[0]?.program[0]).toBe(process.execPath);
  });

  test('a drain that cannot start is logged, and the other hosts still hand off', async () => {
    launchFails = true;
    await handOffToInstalledEngine(
      'run',
      ['a', 'b'],
      undefined,
      loadEngine(process.execPath, false)
    );
    expect(launched.map(launch => launch.args.at(-1))).toEqual(['a', 'b']);
    expect(logged).toEqual([
      { level: 'error', fields: expect.objectContaining({ hostId: 'a' }) },
      { level: 'error', fields: expect.objectContaining({ hostId: 'b' }) },
    ]);
  });
});
