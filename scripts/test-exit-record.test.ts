// @archon-test-windows
/**
 * The exit record (`test-exit-record.ts`), proven through the package runner: a group whose
 * process ends without reaching the end of its run gets a `✖` line, and a failure Bun
 * reported does not. On Windows the outside kill is `TerminateProcess(handle, 1)`, the ending
 * that left a log of passing tests and exit code 1 in #7539.
 */
import { expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { testTimeout, trackTempRoots } from '@archon/paths/test-utils';
import { TEST_ISOLATION_DIRECTIVE } from './package-test-groups';

const track = trackTempRoots();
const runner = join(import.meta.dir, 'package-tests.ts');

/** A fixture package with one isolated group per file; `preload` loads the shared preload. */
function fixture(files: Record<string, string>, preload: boolean): string {
  const root = track(mkdtempSync(join(tmpdir(), 'test-exit-record-')));
  mkdirSync(join(root, 'src'));
  writeFileSync(join(root, 'package.json'), JSON.stringify({ name: '@archon/fixture' }));
  if (preload) {
    const path = JSON.stringify(join(import.meta.dir, 'test-preload.ts'));
    writeFileSync(join(root, 'bunfig.toml'), `[test]\npreload = [${path}]\n`);
  }
  for (const [name, body] of Object.entries(files)) {
    writeFileSync(
      join(root, 'src', `${name}.test.ts`),
      `${TEST_ISOLATION_DIRECTIVE}\nimport { test, expect } from 'bun:test';\n${body}`
    );
  }
  return root;
}

/** Runs every file as a requested run, which finishes each group after one fails. */
async function runAll(root: string, names: string[]) {
  const child = Bun.spawn(
    [process.execPath, 'run', runner, ...names.map(name => `./src/${name}.test.ts`)],
    {
      cwd: root,
      stdout: 'pipe',
      stderr: 'pipe',
      env: { ...process.env, ARCHON_TELEMETRY_DISABLED: '1', ARCHON_TEST_PART: '' },
    }
  );
  const [status, stdout] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  /** The `✖` line and what follows it, for the group that runs `name`. */
  const unreported = (name: string): string | undefined => {
    const marker = `✖ @archon/fixture ./src/${name}.test.ts: `;
    const at = stdout.indexOf(marker);
    return at < 0 ? undefined : stdout.slice(at + marker.length);
  };
  return { status, unreported };
}

/** Ends its own process from outside, as another process's kill would. */
const killedFromOutside = `test('killed', async () => {
  Bun.spawnSync([process.execPath, '-e', 'process.kill(Number(process.argv[1]), "SIGKILL")', String(process.pid)]);
  await Bun.sleep(10_000);
});`;

test(
  'a group that does not reach the end of its run is named, and a failure Bun reported is not',
  async () => {
    const root = fixture(
      {
        killed: killedFromOutside,
        exits: `function bailOutOfTheRun() { process.exit(1); }\ntest('exits', () => bailOutOfTheRun());`,
        fails: `test('fails', () => expect(1).toBe(2));`,
        'fails-to-load': `throw new Error('load');`,
      },
      true
    );
    const { status, unreported } = await runAll(root, [
      'killed',
      'exits',
      'fails',
      'fails-to-load',
    ]);
    expect(status).not.toBe(0);
    expect(unreported('killed')).toBeDefined();
    expect(unreported('exits')).toContain('bailOutOfTheRun');
    expect(unreported('fails')).toBeUndefined();
    expect(unreported('fails-to-load')).toBeUndefined();
  },
  testTimeout(60_000)
);

test(
  'a package that does not load the preload gets no line',
  async () => {
    const root = fixture({ killed: killedFromOutside }, false);
    const { status, unreported } = await runAll(root, ['killed']);
    expect(status).not.toBe(0);
    expect(unreported('killed')).toBeUndefined();
  },
  testTimeout(30_000)
);
