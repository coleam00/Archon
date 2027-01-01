import { describe, expect, test } from 'bun:test';
import { copyFileSync, mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { trackTempRoots } from '@archon/paths/test-utils';

const REPO_ROOT = resolve(import.meta.dir, '..');
const SCRIPT_PATH = join(REPO_ROOT, 'scripts', 'check-staged.ts');
const LOGO_PNG = join(REPO_ROOT, 'assets', 'logo.png');
const BIOME_CONFIG = join(REPO_ROOT, 'biome.jsonc');
const BIOME_PLUGIN = 'packages/core/src/db/sql-in-list.grit';

const trackTempRoot = trackTempRoots();

function makeRepo(): string {
  const dir = trackTempRoot(mkdtempSync(join(tmpdir(), 'archon-check-staged-')));
  copyFileSync(BIOME_CONFIG, join(dir, 'biome.jsonc'));
  mkdirSync(dirname(join(dir, BIOME_PLUGIN)), { recursive: true });
  copyFileSync(join(REPO_ROOT, BIOME_PLUGIN), join(dir, BIOME_PLUGIN));
  symlinkSync(join(REPO_ROOT, 'node_modules'), join(dir, 'node_modules'));
  const init = Bun.spawnSync(['git', 'init', '-b', 'main'], {
    cwd: dir,
    stdout: 'pipe',
    stderr: 'pipe',
  });
  if (init.exitCode !== 0) {
    throw new Error(`git init failed: ${new TextDecoder().decode(init.stderr)}`);
  }
  return dir;
}

function stage(repo: string, relPath: string, content: Uint8Array | string): void {
  const fullPath = join(repo, relPath);
  mkdirSync(dirname(fullPath), { recursive: true });
  writeFileSync(fullPath, content);
  const add = Bun.spawnSync(['git', 'add', '--', relPath], {
    cwd: repo,
    stdout: 'pipe',
    stderr: 'pipe',
  });
  if (add.exitCode !== 0) {
    throw new Error(`git add failed: ${new TextDecoder().decode(add.stderr)}`);
  }
}

function runCheckStaged(repo: string): { exitCode: number | null; stdout: string; stderr: string } {
  const result = Bun.spawnSync(['bun', SCRIPT_PATH], {
    cwd: repo,
    stdout: 'pipe',
    stderr: 'pipe',
  });
  return {
    exitCode: result.exitCode,
    stdout: new TextDecoder().decode(result.stdout),
    stderr: new TextDecoder().decode(result.stderr),
  };
}

describe('check-staged', () => {
  test('passes when a PNG is staged in an included path and in an excluded path', () => {
    const repo = makeRepo();
    const png = Bun.file(LOGO_PNG);
    copyFileSync(LOGO_PNG, join(repo, 'zz.png'));
    mkdirSync(join(repo, 'docs'), { recursive: true });
    copyFileSync(LOGO_PNG, join(repo, 'docs', 'zz.png'));
    expect(png.size).toBeGreaterThan(0);
    const add = Bun.spawnSync(['git', 'add', '--', 'zz.png', 'docs/zz.png'], {
      cwd: repo,
      stdout: 'pipe',
      stderr: 'pipe',
    });
    expect(add.exitCode).toBe(0);

    const result = runCheckStaged(repo);
    expect(result.exitCode).toBe(0);
    expect(result.stderr).toBe('');
  });

  test('passes when invalid UTF-8 bytes are staged without a NUL byte', () => {
    const repo = makeRepo();
    stage(repo, 'font.woff2', new Uint8Array([0xff, 0xfe, 0xfd]));

    const result = runCheckStaged(repo);
    expect(result.exitCode).toBe(0);
    expect(result.stderr).toBe('');
  });

  test('fails and names only the unformatted TypeScript file when staged alongside a PNG', () => {
    const repo = makeRepo();
    copyFileSync(LOGO_PNG, join(repo, 'zz.png'));
    const addPng = Bun.spawnSync(['git', 'add', '--', 'zz.png'], {
      cwd: repo,
      stdout: 'pipe',
      stderr: 'pipe',
    });
    expect(addPng.exitCode).toBe(0);
    stage(repo, 'bad.ts', 'const x=1\n');

    const result = runCheckStaged(repo);
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain('bad.ts: not formatted.');
    expect(result.stderr).not.toContain('zz.png');
  });

  test('passes when a correctly formatted TypeScript file is staged', () => {
    const repo = makeRepo();
    stage(repo, 'good.ts', 'export const x = 1;\n');

    const result = runCheckStaged(repo);
    expect(result.exitCode).toBe(0);
    expect(result.stderr).toBe('');
  });

  test('fails with a UTF-8 error when a Latin-1 TypeScript file is staged', () => {
    const repo = makeRepo();
    const prefix = new TextEncoder().encode("export const cafe = 'caf");
    const suffix = new TextEncoder().encode("';\n");
    const latin1 = new Uint8Array([...prefix, 0xe9, ...suffix]);
    stage(repo, 'latin1.ts', latin1);

    const result = runCheckStaged(repo);
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain('latin1.ts');
    expect(result.stderr).toContain('not valid UTF-8');
  });
});
