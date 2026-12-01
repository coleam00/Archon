// @archon-test-windows
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { existsSync, readdirSync, statSync } from 'fs';
import { mkdtemp, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import { delimiter, join } from 'path';
import {
  archonCliInvocation,
  installArchonCliShim,
  publishArchonCliCommand,
  readArchonCliCommand,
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

  /** Run the shim through `sh`, as bash nodes and agent shells reach it (Git Bash on Windows). */
  function runShim(shimDir: string, args: string[], env?: NodeJS.ProcessEnv): unknown {
    const child = Bun.spawnSync([Bun.which('sh') ?? 'sh', join(shimDir, 'archon'), ...args], {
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
    const shimDir = installArchonCliShim([process.execPath, await argsFixture()], undefined);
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
      shimDir = installArchonCliShim(
        [process.execPath, await argsFixture(), 'literal\\argument'],
        undefined
      );
    } finally {
      if (platform) Object.defineProperty(process, 'platform', platform);
    }
    expect(runShim(shimDir, ['x'])).toEqual(['literal\\argument', 'x']);
  });

  it.skipIf(process.platform === 'win32')(
    'bakes a bare executable name as the file it names on the PATH it is put in front of',
    async () => {
      const sdkBin = track(await mkdtemp(join(tmpdir(), 'sdk-bin-')));
      await writeFile(join(sdkBin, 'archon'), '#!/bin/sh\nprintf \'["sdk-archon","%s"]\' "$1"\n', {
        mode: 0o755,
      });
      const shimDir = installArchonCliShim(['archon'], sdkBin);
      // With the shim first on PATH, the bare name would find the shim itself.
      expect(runShim(shimDir, ['x'], { PATH: shimDir + delimiter + sdkBin })).toEqual([
        'sdk-archon',
        'x',
      ]);
      expect(() => installArchonCliShim(['archon'], join(sdkBin, 'missing'))).toThrow(
        "ARCHON_CLI_COMMAND names 'archon', which is not on PATH"
      );
    }
  );

  it('gives each engine argv its own directory and leaves an unchanged shim alone', () => {
    const first = installArchonCliShim(['/opt/a/archon'], undefined);
    const second = installArchonCliShim(['/opt/b/archon'], undefined);
    expect(first).not.toBe(second);
    const shim = join(first, 'archon');
    const before = statSync(shim).mtimeMs;
    expect(installArchonCliShim(['/opt/a/archon'], undefined)).toBe(first);
    expect(statSync(shim).mtimeMs).toBe(before);
  });
});
