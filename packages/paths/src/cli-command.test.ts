// @archon-test-windows
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { existsSync, readdirSync, statSync, writeFileSync } from 'fs';
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import { join, resolve } from 'path';
import {
  archonCliInvocation,
  installArchonCliShim,
  publishArchonCliCommand,
  readArchonCliCommand,
  stableExecutable,
} from './cli-command';
import { trackTempRoots } from './test-utils';

describe('archon CLI host command', () => {
  it('re-enters the source checkout CLI entry through the running Bun', () => {
    const [runtime, flag, entry, ...rest] = archonCliInvocation();
    expect(runtime).toBe(process.execPath);
    expect(flag).toBe('--no-env-file');
    expect(entry).toBe(join(import.meta.dir, '..', '..', 'cli', 'src', 'cli.ts'));
    expect(existsSync(entry ?? '')).toBe(true);
    expect(rest).toEqual([]);
  });

  it('publishes the invocation as a JSON argv array', () => {
    const env: NodeJS.ProcessEnv = {};
    publishArchonCliCommand(env);
    expect(JSON.parse(env.ARCHON_CLI_COMMAND ?? 'null')).toEqual(archonCliInvocation());
  });

  describe('a host publishing its own command', () => {
    const track = trackTempRoots();

    // `Path` is how cmd and Task Scheduler spell the key on Windows.
    it.skipIf(process.platform === 'win32').each(['PATH', 'Path'])(
      "publishes a bare executable as the file it names on the host's %s",
      async key => {
        const hostBin = track(await mkdtemp(join(tmpdir(), 'host-bin-')));
        await writeFile(join(hostBin, 'archon'), '#!/bin/sh\n', { mode: 0o755 });
        const env: NodeJS.ProcessEnv = { [key]: hostBin };
        publishArchonCliCommand(env, ['archon', '--flag']);
        expect(JSON.parse(env.ARCHON_CLI_COMMAND ?? 'null')).toEqual([
          join(hostBin, 'archon'),
          '--flag',
        ]);
        expect(() =>
          publishArchonCliCommand({ [key]: join(hostBin, 'missing') }, ['archon'])
        ).toThrow("Cannot publish ARCHON_CLI_COMMAND: 'archon' is not on PATH");
      }
    );
  });
});

describe('ARCHON_CLI_COMMAND', () => {
  it('reads a non-empty JSON string array and nothing else', () => {
    expect(readArchonCliCommand({ ARCHON_CLI_COMMAND: '["bun","cli.ts"]' })).toEqual([
      'bun',
      'cli.ts',
    ]);
    for (const value of [undefined, '', 'not json', '[]', '[1]', '"archon"']) {
      expect(readArchonCliCommand({ ARCHON_CLI_COMMAND: value })).toBeUndefined();
    }
  });
});

describe('archon CLI shim', () => {
  const track = trackTempRoots();
  let savedHome: string | undefined;
  beforeEach(async () => {
    savedHome = process.env.ARCHON_HOME;
    process.env.ARCHON_HOME = track(await mkdtemp(join(tmpdir(), 'archon-shim-')));
  });
  afterEach(() => {
    if (savedHome === undefined) delete process.env.ARCHON_HOME;
    else process.env.ARCHON_HOME = savedHome;
  });

  /**
   * Run the shim from a shell script that calls it with `args`, as a bash node does (Git Bash
   * on Windows). The arguments are written into the script, not passed on sh's own command
   * line: from a native Windows process, Git Bash re-parses its command line with its own
   * quoting, which is not the path a bash node's arguments take.
   */
  function runShim(shimDir: string, args: string[], env?: NodeJS.ProcessEnv): unknown {
    const quote = (part: string): string => `'${part.replaceAll("'", "'\\''")}'`;
    const runner = join(process.env.ARCHON_HOME ?? '', 'run-shim.sh');
    writeFileSync(
      runner,
      `${[join(shimDir, 'archon').replaceAll('\\', '/'), ...args].map(quote).join(' ')}\n`
    );
    const child = Bun.spawnSync([Bun.which('sh') ?? 'sh', runner], {
      stdout: 'pipe',
      env,
      timeout: 10_000,
    });
    expect(child.exitCode).toBe(0);
    return JSON.parse(child.stdout.toString());
  }

  async function argsFixture(): Promise<string> {
    const fixture = join(process.env.ARCHON_HOME ?? '', "print args's.ts");
    await writeFile(fixture, 'console.log(JSON.stringify(process.argv.slice(2)));\n');
    return fixture;
  }

  it('execs the baked argv with the caller arguments verbatim', async () => {
    const shimDir = installArchonCliShim([process.execPath, await argsFixture()]);
    const args = ['a b', "it's", '$x', '"q"'];
    expect(runShim(shimDir, args)).toEqual(args);
    expect(readdirSync(shimDir)).toEqual(['archon']);
  });

  // The Windows branch rewrites the executable's separators for Git Bash; a fixed argument
  // after it reaches the engine exactly as a script node's direct spawn passes it.
  it('keeps a baked argument verbatim on Windows, backslashes included', async () => {
    const platform = Object.getOwnPropertyDescriptor(process, 'platform');
    Object.defineProperty(process, 'platform', { value: 'win32' });
    let shimDir: string;
    try {
      shimDir = installArchonCliShim([process.execPath, await argsFixture(), 'literal\\argument']);
    } finally {
      if (platform) Object.defineProperty(process, 'platform', platform);
    }
    expect(runShim(shimDir, ['x'])).toEqual(['literal\\argument', 'x']);
  });

  it('refuses to bake a bare or missing executable, which would find the shim itself', () => {
    expect(() => installArchonCliShim(['archon'])).toThrow(
      "ARCHON_CLI_COMMAND names 'archon', not an absolute path"
    );
    expect(() => installArchonCliShim([])).toThrow(
      "ARCHON_CLI_COMMAND names '', not an absolute path"
    );
  });

  it('gives each engine argv its own directory and leaves an unchanged shim alone', () => {
    const first = installArchonCliShim(['/opt/a/archon']);
    const second = installArchonCliShim(['/opt/b/archon']);
    expect(first).not.toBe(second);
    // The whole argv names the engine: one runtime running two entries is two engines.
    expect(installArchonCliShim(['/opt/a/archon', 'one.ts'])).not.toBe(
      installArchonCliShim(['/opt/a/archon', 'two.ts'])
    );
    const shim = join(first, 'archon');
    const before = statSync(shim).mtimeMs;
    expect(installArchonCliShim(['/opt/a/archon'])).toBe(first);
    expect(statSync(shim).mtimeMs).toBe(before);
  });
});

describe('stableExecutable', () => {
  const track = trackTempRoots();
  const testOnPosixHost = it.skipIf(process.platform === 'win32');

  async function scratch(): Promise<string> {
    return realpath(track(await mkdtemp(join(tmpdir(), 'archon-invoked-'))));
  }

  /** A stand-in executable: a script, never a copied system binary. */
  async function stub(path: string): Promise<string> {
    await mkdir(resolve(path, '..'), { recursive: true });
    await writeFile(path, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    return path;
  }

  /**
   * An executable kept per version, as Homebrew keeps it: the file in the version's directory,
   * the version's own `bin` link to it when `inKeg`, and the prefix's `bin` link a package
   * manager repoints on upgrade.
   */
  async function versionedInstall(
    name: string,
    options: { inKeg?: boolean } = {}
  ): Promise<{ root: string; link: string; file: string }> {
    const root = await scratch();
    const version = join(root, 'Cellar', name, '1.0');
    const file = await stub(join(version, options.inKeg ? 'libexec' : 'bin', name));
    let target = file;
    if (options.inKeg) {
      target = join(version, 'bin', name);
      await mkdir(join(version, 'bin'));
      await symlink(file, target);
    }
    const link = join(root, 'bin', name);
    await mkdir(join(root, 'bin'));
    await symlink(target, link);
    return { root, link, file };
  }

  testOnPosixHost.each(['archon', 'bun'])(
    'takes the prefix link to a versioned %s, from the running file alone',
    async name => {
      const { link, file } = await versionedInstall(name);
      expect(stableExecutable(file)).toBe(link);
    }
  );

  testOnPosixHost('takes the outermost link, not one inside the versioned directory', async () => {
    const { link, file } = await versionedInstall('archon', { inKeg: true });
    expect(stableExecutable(file)).toBe(link);
  });

  testOnPosixHost('never takes a link that leads to another version', async () => {
    const { root, file } = await versionedInstall('archon');
    const newer = await stub(join(root, 'Cellar', 'archon', '2.0', 'bin', 'archon'));
    await rm(join(root, 'bin', 'archon'));
    await symlink(newer, join(root, 'bin', 'archon'));
    expect(stableExecutable(file)).toBe(file);
  });

  testOnPosixHost('keeps a real-file install and an executable that does not resolve', async () => {
    const root = await scratch();
    const file = await stub(join(root, '.archon', 'bin', 'archon'));
    expect(stableExecutable(file)).toBe(file);
    expect(stableExecutable(join(root, 'gone', 'archon'))).toBe(join(root, 'gone', 'archon'));
  });
});
