import { afterAll, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EMBEDDED_BUN_SCRIPT_FLAG } from '@archon/paths/cli-command';
import { removeTempTree } from '@archon/paths/test-utils';
import { scriptApiPreload } from '@archon/workflows/script-api/preload';

const ENTRY = join(import.meta.dir, 'entry.ts');
const roots: string[] = [];
const tempRoot = (): string => {
  const dir = mkdtempSync(join(tmpdir(), 'archon-embedded-script-'));
  roots.push(dir);
  return dir;
};
afterAll(() => {
  for (const dir of roots) removeTempTree(dir);
});

/** Starts the entry as a compiled Archon would (it autoloads no .env), in the Bun running this test. */
function run(
  script: string,
  options: { cwd?: string; input?: string; env?: NodeJS.ProcessEnv } = {}
) {
  const dir = tempRoot();
  const preload = scriptApiPreload(dir);
  return spawnSync(
    process.execPath,
    ['--no-env-file', ENTRY, EMBEDDED_BUN_SCRIPT_FLAG, preload, script],
    {
      cwd: options.cwd ?? dir,
      input: options.input,
      env: options.env ?? process.env,
      encoding: 'utf8',
    }
  );
}

test('a named script runs with the archon:script module and none of the CLI around it', () => {
  const dir = tempRoot();
  const file = join(dir, 'job.ts');
  writeFileSync(
    file,
    "import * as api from 'archon:script';\nconsole.log(JSON.stringify({ api: typeof api, argv: process.argv.length }));"
  );
  const result = run(file);
  expect(result.status).toBe(0);
  expect(JSON.parse(result.stdout)).toEqual({ api: 'object', argv: 2 });
});

test('a script from stdin resolves its imports from the working directory and leaves no file behind', () => {
  const cwd = tempRoot();
  writeFileSync(join(cwd, 'value.ts'), 'export const value: string = "from cwd";');
  const before = readdirSync(tmpdir()).filter(name => name.startsWith('archon-script-'));
  const result = run('-', {
    cwd,
    input: 'import { value } from "./value.ts";\nconsole.log(value);',
  });
  expect(result.stdout.trim()).toBe('from cwd');
  expect(readdirSync(tmpdir()).filter(name => name.startsWith('archon-script-'))).toEqual(before);
});

test('a failing script exits 1 with its error, and process.exitCode is kept', () => {
  const dir = tempRoot();
  writeFileSync(join(dir, 'bad.ts'), 'throw new Error("boom");');
  writeFileSync(join(dir, 'code.ts'), 'process.exitCode = 3;');
  const bad = run(join(dir, 'bad.ts'));
  expect(bad.status).toBe(1);
  expect(bad.stderr).toContain('boom');
  expect(run(join(dir, 'code.ts')).status).toBe(3);
});

test('work the script left pending still finishes before the process ends', () => {
  const dir = tempRoot();
  writeFileSync(join(dir, 'late.ts'), 'setTimeout(() => console.log("late"), 100);');
  expect(run(join(dir, 'late.ts')).stdout.trim()).toBe('late');
});

test('a script sees itself as the main module, as under bun run', () => {
  const dir = tempRoot();
  writeFileSync(join(dir, 'main.ts'), 'if (import.meta.main) console.log("main");');
  expect(run(join(dir, 'main.ts')).stdout.trim()).toBe('main');
  expect(
    run('-', { input: 'if (import.meta.main) console.log("inline main");' }).stdout.trim()
  ).toBe('inline main');
});

test('an exit code set early waits for pending work, and an inline script that exits leaves no file', () => {
  const before = readdirSync(tmpdir()).filter(name => name.startsWith('archon-script-'));
  const late = run('-', {
    input: 'process.exitCode = 4; setTimeout(() => console.log("late"), 100);',
  });
  expect(late.status).toBe(4);
  expect(late.stdout.trim()).toBe('late');
  expect(run('-', { input: 'process.exit(5);' }).status).toBe(5);
  expect(readdirSync(tmpdir()).filter(name => name.startsWith('archon-script-'))).toEqual(before);
});

test('the script starts with the environment it was given, not the CLI repository env', () => {
  const cwd = tempRoot();
  writeFileSync(join(cwd, '.env'), 'ARCHON_EMBEDDED_ENV_CANARY=loaded\n');
  const result = run('-', {
    cwd,
    input: 'console.log(process.env.ARCHON_EMBEDDED_ENV_CANARY ?? "unset");',
  });
  expect(result.stdout.trim()).toBe('unset');
});
