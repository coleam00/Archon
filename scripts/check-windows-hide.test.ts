import { describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { trackTempRoots } from '@archon/paths/test-utils';
import { checkSource, parseScope, windowsHideFiles } from './check-windows-hide';

const track = trackTempRoots();

const CHILD_PROCESS = "import { spawn, execFile, exec } from 'node:child_process';\n";

describe('checkSource', () => {
  test('fails a spawn with no windowsHide, naming the file and line', () => {
    const failures = checkSource(
      'src/a.ts',
      `${CHILD_PROCESS}spawn('git', ['status'], { cwd: '.' });\n`
    );
    expect(failures).toHaveLength(1);
    expect(failures[0]).toStartWith('src/a.ts:2: spawn() can open a console window on Windows;');
  });

  test('passes a spawn that sets windowsHide', () => {
    expect(
      checkSource(
        'src/a.ts',
        `${CHILD_PROCESS}spawn('git', ['status'], { cwd: '.', windowsHide: true });\n`
      )
    ).toEqual([]);
  });

  test('reads Bun.spawnSync and an aliased import', () => {
    expect(checkSource('src/a.ts', "Bun.spawnSync(['git', 'init']);\n")).toHaveLength(1);
    expect(
      checkSource(
        'src/a.ts',
        "import { exec as run } from 'node:child_process';\nrun('where copilot');\n"
      )
    ).toHaveLength(1);
    expect(
      checkSource(
        'src/a.ts',
        "import { exec as run } from 'node:child_process';\nrun('where copilot', { windowsHide: true });\n"
      )
    ).toEqual([]);
  });

  test('reads a namespace import', () => {
    expect(
      checkSource(
        'src/a.ts',
        "import * as cp from 'node:child_process';\ncp.execFile('docker', [], {});\n"
      )
    ).toHaveLength(1);
  });

  test('reads a named import that spans lines', () => {
    expect(
      checkSource(
        'src/a.ts',
        "import {\n  spawn,\n} from 'node:child_process';\nspawn('git', ['status']);\n"
      )
    ).toHaveLength(1);
  });

  test('reads the child_process import after another import', () => {
    expect(
      checkSource(
        'src/a.ts',
        "import { readFileSync } from 'node:fs';\nimport { spawn } from 'node:child_process';\nspawn('git', ['status']);\n"
      )
    ).toHaveLength(1);
  });

  test('fails a spawn whose windowsHide is false or a bare variable', () => {
    expect(
      checkSource('src/a.ts', `${CHILD_PROCESS}spawn('git', [], { windowsHide: false });\n`)
    ).toHaveLength(1);
    expect(
      checkSource('src/a.ts', `${CHILD_PROCESS}spawn('git', [], { windowsHide });\n`)
    ).toHaveLength(1);
  });

  test('does not match a method that merely shares a spawner name', () => {
    expect(checkSource('src/a.ts', `${CHILD_PROCESS}const match = /run/.exec('run');\n`)).toEqual(
      []
    );
  });

  test('still reads a spawn after a regex literal that holds a backtick', () => {
    const backtick = String.fromCharCode(96);
    expect(
      checkSource(
        'src/a.ts',
        `${CHILD_PROCESS}const pattern = /${backtick}/g;\nspawn('git', ['status']);\n`
      )
    ).toHaveLength(1);
  });

  test('reads a default and named import together', () => {
    const both = "import cp, { spawn } from 'node:child_process';\n";
    expect(checkSource('src/a.ts', `${both}spawn('git', ['status']);\n`)).toHaveLength(1);
    expect(checkSource('src/a.ts', `${both}cp.execFile('git', ['status']);\n`)).toHaveLength(1);
  });

  test('reads require bindings and a require call used directly', () => {
    expect(
      checkSource(
        'src/a.ts',
        "const { spawn: run } = require('node:child_process');\nrun('git', ['status']);\n"
      )
    ).toHaveLength(1);
    expect(
      checkSource('src/a.ts', "const cp = require('node:child_process');\ncp.exec('git status');\n")
    ).toHaveLength(1);
    expect(
      checkSource('src/a.ts', "require('node:child_process').spawn('git', ['status']);\n")
    ).toHaveLength(1);
  });

  test('does not accept windowsHide nested inside another value', () => {
    expect(
      checkSource(
        'src/a.ts',
        `${CHILD_PROCESS}spawn('git', [JSON.stringify({ windowsHide: true })]);\n`
      )
    ).toHaveLength(1);
  });

  test('accepts windowsHide beside a spread of shared options', () => {
    expect(
      checkSource(
        'src/a.ts',
        `${CHILD_PROCESS}spawn('git', ['status'], { ...base, windowsHide: true });\n`
      )
    ).toEqual([]);
    expect(
      checkSource(
        'src/a.ts',
        `${CHILD_PROCESS}const base = { windowsHide: true };\nspawn('git', ['status'], { ...base });\n`
      )
    ).toEqual([]);
  });

  test('rejects windowsHide that a later spread can override', () => {
    expect(
      checkSource(
        'src/a.ts',
        `${CHILD_PROCESS}spawn('git', ['status'], { windowsHide: true, ...shared });\n`
      )
    ).toHaveLength(1);
  });

  test('accepts an exemption written inside an empty options object', () => {
    expect(
      checkSource(
        'src/a.ts',
        `${CHILD_PROCESS}Bun.spawn(['cmd.exe'], {\n  // windows-hide-exempt: the operator needs the console\n});\n`
      )
    ).toEqual([]);
  });

  test('does not require windowsHide for a test spawn that is explicitly not detached', () => {
    expect(
      checkSource(
        'src/a.test.ts',
        `${CHILD_PROCESS}spawn('git', ['init'], { detached: false, stdio: 'ignore' });\n`
      )
    ).toEqual([]);
  });

  test('reads detachment through a local options object', () => {
    expect(
      checkSource(
        'src/a.test.ts',
        `${CHILD_PROCESS}const options = { detached: true, stdio: 'ignore' };\nspawn('git', ['init'], options);\n`
      )
    ).toHaveLength(1);
    expect(
      checkSource(
        'src/a.test.ts',
        `${CHILD_PROCESS}const options = { detached: false, stdio: 'ignore' };\nspawn('git', ['init'], options);\n`
      )
    ).toEqual([]);
  });

  test('holds a test spawn to windowsHide when its options cannot be read', () => {
    expect(
      checkSource(
        'src/a.test.ts',
        `${CHILD_PROCESS}function run(options: object) {\n  spawn('git', ['init'], options);\n}\n`
      )
    ).toHaveLength(1);
  });

  test('does not read a plain args parameter as options', () => {
    expect(
      checkSource(
        'src/a.test.ts',
        `${CHILD_PROCESS}function run(args: string[]) {\n  spawn('git', args);\n}\n`
      )
    ).toEqual([]);
  });

  test('reads options one slot earlier when execFile ends with a callback', () => {
    expect(
      checkSource('src/a.ts', `${CHILD_PROCESS}execFile('git', { windowsHide: true }, done);\n`)
    ).toEqual([]);
    expect(
      checkSource('src/a.ts', `${CHILD_PROCESS}execFile('git', ['status'], done);\n`)
    ).toHaveLength(1);
  });

  test('does not trust a local object another scope redeclares', () => {
    expect(
      checkSource(
        'src/a.ts',
        `${CHILD_PROCESS}const options = { windowsHide: false };\nspawn('git', [], options);\nfunction other() {\n  const options = { windowsHide: true };\n}\n`
      )
    ).toHaveLength(1);
  });

  test('does not trust a local object whose property changed', () => {
    expect(
      checkSource(
        'src/a.ts',
        `${CHILD_PROCESS}const options = { windowsHide: true };\noptions.windowsHide = false;\nspawn('git', [], options);\n`
      )
    ).toHaveLength(1);
  });

  test('reads a local object spread more than once', () => {
    expect(
      checkSource(
        'src/a.ts',
        `${CHILD_PROCESS}const base = { windowsHide: true };\nspawn('git', [], { ...base, ...base });\n`
      )
    ).toEqual([]);
  });

  test('does not accept a computed key that can overwrite windowsHide', () => {
    expect(
      checkSource(
        'src/a.ts',
        `${CHILD_PROCESS}spawn('git', [], { windowsHide: true, [key]: false });\n`
      )
    ).toHaveLength(1);
  });

  test('keeps a template with a nested template or object literal opaque', () => {
    expect(checkSource('src/a.ts', "const example = `outer ${`Bun.spawn('git')`}`;\n")).toEqual([]);
    expect(
      checkSource('src/a.ts', "const example = `${ { text: 'Bun.spawn()' }.text }`;\n")
    ).toEqual([]);
  });

  test('passes with an exempt comment on the call line or the line above', () => {
    expect(
      checkSource(
        'src/a.ts',
        `${CHILD_PROCESS}spawn('gh', ['auth', 'login'], { stdio: 'inherit' }); // windows-hide-exempt: the OAuth prompt is visible\n`
      )
    ).toEqual([]);
    expect(
      checkSource(
        'src/a.ts',
        `${CHILD_PROCESS}// windows-hide-exempt: opens a terminal for the operator\nspawn('cmd.exe', [], {});\n`
      )
    ).toEqual([]);
  });

  test('refuses an exemption with no reason', () => {
    const failures = checkSource(
      'src/a.ts',
      `${CHILD_PROCESS}spawn('cmd.exe', [], {}); // windows-hide-exempt:\n`
    );
    expect(failures).toHaveLength(1);
  });

  test('only holds a test spawn to windowsHide when it detaches', () => {
    expect(
      checkSource('src/a.test.ts', `${CHILD_PROCESS}spawn('git', ['init'], { stdio: 'ignore' });\n`)
    ).toEqual([]);
    expect(
      checkSource(
        'src/a.test.ts',
        `${CHILD_PROCESS}spawn('git', ['init'], { detached: true, stdio: 'ignore' });\n`
      )
    ).toHaveLength(1);
    expect(
      checkSource(
        'src/a.test.ts',
        `${CHILD_PROCESS}spawn('git', ['init'], { detached: true, stdio: 'ignore', windowsHide: true });\n`
      )
    ).toEqual([]);
    expect(
      checkSource(
        'src/fixtures/owner.ts',
        `${CHILD_PROCESS}spawn('git', ['init'], { detached: true, stdio: 'ignore' });\n`
      )
    ).toHaveLength(1);
  });
});

describe('windowsHideFiles', () => {
  test('reads every checked path without a scope and only the scoped directories with one', () => {
    const root = track(realpathSync(mkdtempSync(join(tmpdir(), 'windows-hide-'))));
    mkdirSync(join(root, 'packages/a/src'), { recursive: true });
    mkdirSync(join(root, 'packages/b/src'), { recursive: true });
    mkdirSync(join(root, 'scripts'), { recursive: true });
    writeFileSync(join(root, 'packages/a/src/a.ts'), 'export {};\n');
    writeFileSync(join(root, 'packages/b/src/b.ts'), 'export {};\n');
    writeFileSync(join(root, 'packages/a/index.ts'), 'export {};\n');
    writeFileSync(join(root, 'scripts/check.ts'), 'export {};\n');
    writeFileSync(join(root, 'scripts/check.test.ts'), 'export {};\n');
    Bun.spawnSync(['git', 'init', '-q'], { cwd: root });

    expect(parseScope(['--scope', 'packages/a/', '--scope', 'scripts'])).toEqual([
      'packages/a',
      'scripts',
    ]);
    expect(windowsHideFiles(root, ['packages/a'])).toEqual([join(root, 'packages/a/src/a.ts')]);
    expect(windowsHideFiles(root, ['scripts'])).toEqual([
      join(root, 'scripts/check.test.ts'),
      join(root, 'scripts/check.ts'),
    ]);
    expect(windowsHideFiles(root, undefined)).toEqual([
      join(root, 'packages/a/src/a.ts'),
      join(root, 'packages/b/src/b.ts'),
      join(root, 'scripts/check.test.ts'),
      join(root, 'scripts/check.ts'),
    ]);
  });
});
