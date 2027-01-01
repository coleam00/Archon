import { afterAll, expect, spyOn, test } from 'bun:test';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setLogSink } from '@archon/paths';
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
  const reader = hostSourceForgeReader(undefined, { HOME: root, ARCHON_HOME: root, PATH: '' });
  const checks = await reader.prChecks({
    remote: 'https://forge.example/a/b.git',
    number: 7,
    revision: 'waited-commit',
  });
  expect(checks.ref).toEqual({ repo: { host: 'forge.example', path: 'a/b' }, number: 7 });
  expect(checks.revision).toBe('waited-commit');
});

test("a branch's checks are read at that branch's head as it is at each read", async () => {
  const root = mkdtempSync(join(tmpdir(), 'source-forge-reader-'));
  roots.push(root);
  const plugin = join(import.meta.dir, '../../../forge/src/fixtures/test-plugin.ts');
  const heads = join(root, 'heads.json');
  writeFileSync(
    join(root, 'config.yaml'),
    `forge:\n  scanPath: false\n  plugins:\n    - plugin: test\n      command: ${JSON.stringify(process.execPath)}\n      args: ["--no-env-file", ${JSON.stringify(plugin)}, "--mode", "branch-heads", "--heads", ${JSON.stringify(heads)}]\n`
  );
  const reader = hostSourceForgeReader(undefined, { HOME: root, ARCHON_HOME: root, PATH: '' });
  const read = async () => {
    const { branch, revision } = await reader.branchChecks({
      remote: 'https://forge.example/a/b.git',
      branch: 'dev',
    });
    return { branch, revision };
  };
  // `dev` is not the default branch: a read of the default branch would answer `main`.
  writeFileSync(heads, JSON.stringify({ main: 'main-head', dev: 'dev-head-1' }));
  expect(await read()).toEqual({ branch: 'dev', revision: 'dev-head-1' });
  writeFileSync(heads, JSON.stringify({ main: 'main-head', dev: 'dev-head-2' }));
  expect(await read()).toEqual({ branch: 'dev', revision: 'dev-head-2' });
});

test('a forge plugin older than the opened-issue read names the operation and how to update it', async () => {
  const root = mkdtempSync(join(tmpdir(), 'source-forge-reader-'));
  roots.push(root);
  const plugin = join(import.meta.dir, '../../../forge/src/fixtures/test-plugin.ts');
  writeFileSync(
    join(root, 'config.yaml'),
    `forge:\n  scanPath: false\n  plugins:\n    - plugin: test\n      command: ${JSON.stringify(process.execPath)}\n      args: ["--no-env-file", ${JSON.stringify(plugin)}, "--mode", "token"]\n`
  );
  const reader = hostSourceForgeReader(undefined, { HOME: root, ARCHON_HOME: root, PATH: '' });
  const read = reader.issuesOpened({
    repo: { host: 'forge.example', path: 'owner/repo' },
    since: '2026-11-24T00:00:00Z',
  });
  await expect(read).rejects.toMatchObject({ kind: 'unsupported_op' });
  await expect(read).rejects.toThrow('does not support workitem.opened');
  await expect(read).rejects.toThrow('archon plugin update');
});

test('one reader picks up a forge config fixed after a failed read, and then keeps it', async () => {
  const root = mkdtempSync(join(tmpdir(), 'source-forge-reader-'));
  roots.push(root);
  const plugin = join(import.meta.dir, '../../../forge/src/fixtures/test-plugin.ts');
  const write = (tokenEnv: string): void => {
    writeFileSync(
      join(root, 'config.yaml'),
      `forge:\n  scanPath: false\n  plugins:\n    - plugin: test\n      command: ${JSON.stringify(process.execPath)}\n      args: ["--no-env-file", ${JSON.stringify(plugin)}, "--mode", "checks"]\n      token_env: ${tokenEnv}\n`
    );
  };
  writeFileSync(join(root, 'config.yaml'), 'forge:\n  hosts: 5\n');
  const reader = hostSourceForgeReader(undefined, {
    HOME: root,
    ARCHON_HOME: root,
    PATH: '',
    TEST_FORGE_TOKEN: 'token',
  });
  const ask = {
    remote: 'https://forge.example/a/b.git',
    number: 7,
    revision: 'waited-commit',
  };
  await expect(reader.prChecks(ask)).rejects.toMatchObject({ name: 'ForgeConfigError' });
  // The file reads, but names a credential variable that is not set.
  write('MISSING_TOKEN');
  await expect(reader.prChecks(ask)).rejects.toMatchObject({ kind: 'no_credential' });
  write('TEST_FORGE_TOKEN');
  expect((await reader.prChecks(ask)).revision).toBe('waited-commit');
  // A config a read succeeded with is kept: breaking the file now does not reach this reader.
  writeFileSync(join(root, 'config.yaml'), 'forge:\n  hosts: 5\n');
  expect((await reader.prChecks(ask)).revision).toBe('waited-commit');
});

test('a remote no plugin claimed is read with a plugin added for it, without a restart', async () => {
  const root = mkdtempSync(join(tmpdir(), 'source-forge-reader-'));
  roots.push(root);
  const plugin = join(import.meta.dir, '../../../forge/src/fixtures/test-plugin.ts');
  writeFileSync(join(root, 'config.yaml'), 'forge:\n  scanPath: false\n  plugins: []\n');
  const reader = hostSourceForgeReader(undefined, { HOME: root, ARCHON_HOME: root, PATH: '' });
  const ask = { remote: 'https://forge.example/a/b.git', number: 7, revision: 'waited-commit' };
  await expect(reader.prChecks(ask)).rejects.toMatchObject({ kind: 'no_plugin_for_host' });
  writeFileSync(
    join(root, 'config.yaml'),
    `forge:\n  scanPath: false\n  plugins:\n    - plugin: test\n      command: ${JSON.stringify(process.execPath)}\n      args: ["--no-env-file", ${JSON.stringify(plugin)}, "--mode", "checks"]\n`
  );
  expect((await reader.prChecks(ask)).revision).toBe('waited-commit');
});

test('a fresh config whose resolve works but whose credentialed read is refused is not kept', async () => {
  const root = mkdtempSync(join(tmpdir(), 'source-forge-reader-'));
  roots.push(root);
  const plugin = join(import.meta.dir, '../../../forge/src/fixtures/test-plugin.ts');
  // The fixture resolves every remote, so only the credentialed read depends on the token.
  const write = (tokenEnv: string): void => {
    writeFileSync(
      join(root, 'config.yaml'),
      `forge:\n  scanPath: false\n  plugins:\n    - plugin: test\n      command: ${JSON.stringify(process.execPath)}\n      args: ["--no-env-file", ${JSON.stringify(plugin)}, "--mode", "checks"]\n      token_env: ${tokenEnv}\n`
    );
  };
  const reader = hostSourceForgeReader(undefined, {
    HOME: root,
    ARCHON_HOME: root,
    PATH: '',
    TEST_FORGE_TOKEN: 'token',
  });
  const working = { remote: 'https://forge.example/a/b.git', number: 7, revision: 'r' };
  const other = { remote: 'https://forge.example/c/d.git', number: 8, revision: 'r' };
  write('MISSING_TOKEN');
  await expect(reader.prChecks(working)).rejects.toMatchObject({ kind: 'no_credential' });
  await expect(reader.prChecks(other)).rejects.toMatchObject({ kind: 'no_credential' });
  write('TEST_FORGE_TOKEN');
  expect((await reader.prChecks(working)).revision).toBe('r');
  // The file breaks again before the other remote retries: its resolve works with it, its
  // checks read does not, so the config the working remote reads with stays.
  write('MISSING_TOKEN');
  await expect(reader.prChecks(other)).rejects.toMatchObject({ kind: 'no_credential' });
  expect((await reader.prChecks(working)).revision).toBe('r');
});

test('a credentialed read the forge refuses logs neither the credential nor the vendor text', async () => {
  const root = mkdtempSync(join(tmpdir(), 'source-forge-reader-'));
  roots.push(root);
  const plugin = join(import.meta.dir, '../../../forge/src/fixtures/test-plugin.ts');
  writeFileSync(
    join(root, 'config.yaml'),
    `forge:\n  scanPath: false\n  plugins:\n    - plugin: test\n      command: ${JSON.stringify(process.execPath)}\n      args: ["--no-env-file", ${JSON.stringify(plugin)}, "--mode", "credentialed-error"]\n      token_env: TEST_FORGE_TOKEN\n`
  );
  // The fixture's refusal carries `vendor-text-sentinel` and repeats the credential.
  const credential = 'credential-sentinel';
  const reader = hostSourceForgeReader(undefined, {
    HOME: root,
    ARCHON_HOME: root,
    PATH: '',
    TEST_FORGE_TOKEN: credential,
  });
  const written: string[] = [];
  const record = (...args: unknown[]): boolean => {
    written.push(args.map(String).join(' '));
    return true;
  };
  const spies = [
    spyOn(process.stdout, 'write').mockImplementation(record),
    spyOn(process.stderr, 'write').mockImplementation(record),
    ...(['log', 'info', 'warn', 'error', 'debug'] as const).map(method =>
      spyOn(console, method).mockImplementation(record)
    ),
  ];
  setLogSink(line => written.push(line));
  try {
    await expect(
      reader.prChecks({ remote: 'https://forge.example/a/b.git', number: 7, revision: 'r' })
    ).rejects.toMatchObject({ kind: 'forge_error' });
  } finally {
    setLogSink(undefined);
    for (const spy of spies) spy.mockRestore();
  }
  const logged = written.join('\n');
  expect(logged).not.toContain('vendor-text-sentinel');
  expect(logged).not.toContain(credential);
});

test('observe reads let the plugin keep answers in its own directory under the Archon home', async () => {
  const root = mkdtempSync(join(tmpdir(), 'source-forge-reader-'));
  roots.push(root);
  const plugin = join(import.meta.dir, '../../../forge/src/fixtures/test-plugin.ts');
  writeFileSync(
    join(root, 'config.yaml'),
    `forge:\n  scanPath: false\n  plugins:\n    - plugin: test\n      command: ${JSON.stringify(process.execPath)}\n      args: ["--no-env-file", ${JSON.stringify(plugin)}, "--mode", "cache-dir"]\n`
  );
  // The fixture refuses every operation with the directory it was given.
  const reader = hostSourceForgeReader(undefined, { HOME: root, ARCHON_HOME: root, PATH: '' });
  await expect(
    reader.prReviews({ remote: 'https://forge.example/a/b.git', number: 7 })
  ).rejects.toThrow(join(root, 'cache', 'forge', 'test'));
});
