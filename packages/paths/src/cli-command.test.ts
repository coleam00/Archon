// @archon-test-windows
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { existsSync, readdirSync, readFileSync, statSync } from 'fs';
import { mkdtemp, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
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

  // Run through `sh`, as bash nodes and agent shells reach it (Git Bash on Windows).
  it('execs the baked argv with the caller arguments verbatim', async () => {
    const home = process.env.ARCHON_HOME ?? '';
    const fixture = join(home, "print args's.ts");
    await writeFile(fixture, 'console.log(JSON.stringify(process.argv.slice(2)));\n');
    const shimDir = installArchonCliShim([process.execPath, fixture]);
    const args = ['a b', "it's", '$x', '"q"'];
    const child = Bun.spawnSync(['sh', join(shimDir, 'archon'), ...args], { stdout: 'pipe' });
    expect(child.exitCode).toBe(0);
    expect(JSON.parse(child.stdout.toString())).toEqual(args);
    expect(readdirSync(shimDir)).toEqual(['archon']);
  });

  it('gives each engine argv its own directory and rewrites only a stale shim', () => {
    const first = installArchonCliShim(['/opt/a/archon']);
    const second = installArchonCliShim(['/opt/b/archon']);
    expect(first).not.toBe(second);
    const shim = join(first, 'archon');
    const before = statSync(shim).mtimeMs;
    expect(installArchonCliShim(['/opt/a/archon'])).toBe(first);
    expect(statSync(shim).mtimeMs).toBe(before);
    expect(readFileSync(shim, 'utf8')).toContain('exec \'/opt/a/archon\' "$@"');
  });
});
