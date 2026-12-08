import { afterAll, expect, test } from 'bun:test';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { removeTempTree } from '@archon/paths/test-utils';
import { hostSourceForgeReader } from './source-forge-reader';

const roots: string[] = [];
afterAll(async () => {
  await Promise.all(roots.map(removeTempTree));
});

test('a pull request’s checks are read for the pull request and commit asked about', async () => {
  const root = mkdtempSync(join(tmpdir(), 'source-forge-reader-'));
  roots.push(root);
  const plugin = join(import.meta.dir, '../../../forge/src/fixtures/test-plugin.ts');
  writeFileSync(
    join(root, 'config.yaml'),
    `forge:\n  scanPath: false\n  plugins:\n    - plugin: test\n      command: ${JSON.stringify(process.execPath)}\n      args: ["--no-env-file", ${JSON.stringify(plugin)}, "--mode", "checks"]\n`
  );
  const reader = hostSourceForgeReader({ HOME: root, ARCHON_HOME: root, PATH: '' });
  const checks = await reader.prChecks({
    remote: 'https://forge.example/a/b.git',
    number: 7,
    revision: 'waited-commit',
  });
  expect(checks.ref).toEqual({ repo: { host: 'forge.example', path: 'a/b' }, number: 7 });
  expect(checks.revision).toBe('waited-commit');
});

test('a forge plugin older than the opened-issue read names the operation and how to update it', async () => {
  const root = mkdtempSync(join(tmpdir(), 'source-forge-reader-'));
  roots.push(root);
  const plugin = join(import.meta.dir, '../../../forge/src/fixtures/test-plugin.ts');
  writeFileSync(
    join(root, 'config.yaml'),
    `forge:\n  scanPath: false\n  plugins:\n    - plugin: test\n      command: ${JSON.stringify(process.execPath)}\n      args: ["--no-env-file", ${JSON.stringify(plugin)}, "--mode", "token"]\n`
  );
  const reader = hostSourceForgeReader({ HOME: root, ARCHON_HOME: root, PATH: '' });
  const read = reader.issuesOpened({
    repo: { host: 'forge.example', path: 'owner/repo' },
    since: '2026-11-24T00:00:00Z',
  });
  await expect(read).rejects.toMatchObject({ kind: 'unsupported_op' });
  await expect(read).rejects.toThrow('does not support workitem.opened');
  await expect(read).rejects.toThrow('archon plugin update');
});

test('a forge config fixed after a failed read is picked up by the next read on the same reader, and then kept', async () => {
  const root = mkdtempSync(join(tmpdir(), 'source-forge-reader-'));
  roots.push(root);
  const plugin = join(import.meta.dir, '../../../forge/src/fixtures/test-plugin.ts');
  writeFileSync(join(root, 'config.yaml'), 'forge:\n  hosts: 5\n');
  const reader = hostSourceForgeReader({ HOME: root, ARCHON_HOME: root, PATH: '' });
  const ask = {
    remote: 'https://forge.example/a/b.git',
    number: 7,
    revision: 'waited-commit',
  };
  await expect(reader.prChecks(ask)).rejects.toMatchObject({ name: 'ForgeConfigError' });
  writeFileSync(
    join(root, 'config.yaml'),
    `forge:\n  scanPath: false\n  plugins:\n    - plugin: test\n      command: ${JSON.stringify(process.execPath)}\n      args: ["--no-env-file", ${JSON.stringify(plugin)}, "--mode", "checks"]\n`
  );
  expect((await reader.prChecks(ask)).revision).toBe('waited-commit');
  // A config read that succeeded is kept: breaking the file now does not reach this reader.
  writeFileSync(join(root, 'config.yaml'), 'forge:\n  hosts: 5\n');
  expect((await reader.prChecks(ask)).revision).toBe('waited-commit');
});
