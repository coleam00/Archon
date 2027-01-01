import { afterEach, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { chmod, mkdir, mkdtemp, rename, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { getProjectSourcePath } from '@archon/paths';
import { trackTempRoots } from '@archon/paths/test-utils';
import { remoteIdentity } from './project-registration-identity';
import {
  assertCheckoutRemote,
  assertSavedCheckoutRemote,
  findRemoteOwner,
  isCheckoutMissing,
  resolveSavedCheckout,
} from './registration-remote';

const trackRoot = trackTempRoots();
const remote = 'https://github.com/owner/repo';

async function fixture(createSource = true): Promise<{ root: string; source: string }> {
  const root = trackRoot(await mkdtemp(join(tmpdir(), 'archon-saved-checkout-')));
  const source = join(root, 'source');
  if (createSource) await mkdir(source);
  return { root, source };
}

for (const suffix of ['', '/', '/./']) {
  test(`accepts an empty managed source with suffix ${JSON.stringify(suffix)}`, async () => {
    const { source } = await fixture();
    await assertSavedCheckoutRemote(source + suffix, remote, source, {});
  });

  test(`requires a managed clone root with suffix ${JSON.stringify(suffix)}`, async () => {
    const { root, source } = await fixture();
    execFileSync('git', ['-C', root, 'init', '-q']);
    execFileSync('git', ['-C', root, 'remote', 'add', 'origin', remote]);
    await writeFile(join(source, 'partial'), 'incomplete clone');

    await expect(assertSavedCheckoutRemote(source + suffix, remote, source, {})).rejects.toThrow(
      'Cannot verify checkout ownership'
    );
  });
}

test('verifies non-managed empty directories even with a trailing slash', async () => {
  const { root, source } = await fixture();
  await expect(
    assertSavedCheckoutRemote(`${source}/`, remote, join(root, 'other'), {})
  ).rejects.toThrow('Cannot verify checkout ownership');
  await expect(assertSavedCheckoutRemote(`${source}/`, remote, null, {})).rejects.toThrow(
    'Cannot verify checkout ownership'
  );
});

test.skipIf(process.platform === 'win32')('does not treat a symlink alias as managed', async () => {
  const { root, source } = await fixture();
  const alias = join(root, 'alias');
  await symlink(source, alias);
  await expect(assertSavedCheckoutRemote(`${alias}/`, remote, source, {})).rejects.toThrow(
    'Cannot verify checkout ownership'
  );
});

const previousArchonHome = process.env.ARCHON_HOME;
afterEach(() => {
  if (previousArchonHome === undefined) delete process.env.ARCHON_HOME;
  else process.env.ARCHON_HOME = previousArchonHome;
});

for (const suffix of ['/', '/../missing/../source']) {
  test(`returns a usable managed checkout path for suffix ${suffix}`, async () => {
    const { root } = await fixture();
    process.env.ARCHON_HOME = root;
    const source = getProjectSourcePath('owner', 'repo');
    await mkdir(source, { recursive: true });
    const saved = source + suffix;
    const checkout = await resolveSavedCheckout(
      {
        kind: 'repo',
        name: 'owner/repo',
        default_cwd: saved,
        storage_key: null,
        repository_url: remote,
      },
      remote,
      {}
    );
    expect(checkout).toBe(source);
    execFileSync('git', ['-C', checkout, 'init', '-q']);
  });
}

// Root ignores search permission, so these layouts would not fail inspection.
const canRevokeSearch = process.platform !== 'win32' && process.getuid?.() !== 0;

test.skipIf(!canRevokeSearch).each([
  {
    name: 'canonical managed source',
    saved: 'managed/source/',
    locked: 'managed',
    managed: 'managed/source',
  },
  { name: 'non-managed checkout', saved: 'foreign/inner', locked: 'foreign', managed: null },
])('refuses when the $name cannot be inspected', async ({ saved, locked, managed }) => {
  const { root } = await fixture(false);
  await mkdir(join(root, 'foreign', 'inner'), { recursive: true });
  await mkdir(join(root, 'managed', 'source'), { recursive: true });
  await chmod(join(root, locked), 0o000);
  try {
    const managedSource = managed && join(root, managed);
    const refusal = assertSavedCheckoutRemote(`${root}/${saved}`, remote, managedSource, {});
    await expect(refusal).rejects.toThrow('Cannot verify checkout ownership');
    await expect(refusal).rejects.toMatchObject({ cause: { code: 'EACCES' } });
  } finally {
    await chmod(join(root, locked), 0o755);
  }
});

test.skipIf(!canRevokeSearch)('refuses an inaccessible local remote target', async () => {
  const { root, source } = await fixture();
  const locked = join(root, 'locked');
  const upstream = join(locked, 'upstream.git');
  await mkdir(upstream, { recursive: true });
  execFileSync('git', ['-C', source, 'init', '-q']);
  execFileSync('git', ['-C', source, 'remote', 'add', 'origin', upstream]);
  await chmod(locked, 0o000);
  try {
    const refusal = assertCheckoutRemote(source, upstream, {});
    await expect(refusal).rejects.toThrow('Cannot verify checkout ownership');
    await expect(refusal).rejects.toMatchObject({ cause: { code: 'EACCES' } });
  } finally {
    await chmod(locked, 0o755);
  }
});

test('refuses a local remote with invalid Git configuration', async () => {
  const { root, source } = await fixture();
  const upstream = join(root, 'upstream.git');
  execFileSync('git', ['init', '--bare', '-q', upstream]);
  await writeFile(join(upstream, 'config'), '[broken');
  execFileSync('git', ['-C', source, 'init', '-q']);
  execFileSync('git', ['-C', source, 'remote', 'add', 'origin', upstream]);
  const refusal = assertCheckoutRemote(source, upstream, {});
  await expect(refusal).rejects.toThrow('Cannot verify checkout ownership');
  await expect(refusal).rejects.toMatchObject({ cause: { kind: 'unclassified' } });
});

test('accepts requested and already-expanded URLs with one-pass checkout-local rewrites', async () => {
  const { root, source } = await fixture();
  const config = join(root, 'gitconfig');
  const previousGlobal = process.env.GIT_CONFIG_GLOBAL;
  const previousNoSystem = process.env.GIT_CONFIG_NOSYSTEM;
  await writeFile(config, '');
  process.env.GIT_CONFIG_GLOBAL = config;
  process.env.GIT_CONFIG_NOSYSTEM = '1';
  try {
    execFileSync('git', ['-C', source, 'init', '-q']);
    execFileSync('git', [
      '-C',
      source,
      'config',
      'url.https://rewrite.invalid/.insteadOf',
      'https://short.invalid/',
    ]);
    execFileSync('git', [
      '-C',
      source,
      'config',
      'url.git@mirror.invalid:.insteadOf',
      'https://rewrite.invalid/',
    ]);
    execFileSync('git', [
      '-C',
      source,
      'remote',
      'add',
      'origin',
      'https://short.invalid/owner/repo.git',
    ]);
    expect(
      execFileSync('git', ['-C', source, 'remote', 'get-url', 'origin'], {
        encoding: 'utf8',
      }).trim()
    ).toBe('https://rewrite.invalid/owner/repo.git');
    await assertCheckoutRemote(source, 'https://rewrite.invalid/owner/repo.git', {});
    await assertCheckoutRemote(source, 'https://short.invalid/owner/repo.git', {});
  } finally {
    if (previousGlobal === undefined) delete process.env.GIT_CONFIG_GLOBAL;
    else process.env.GIT_CONFIG_GLOBAL = previousGlobal;
    if (previousNoSystem === undefined) delete process.env.GIT_CONFIG_NOSYSTEM;
    else process.env.GIT_CONFIG_NOSYSTEM = previousNoSystem;
  }
});

test.each([
  ['https://github.com/acme/app', 'ssh://git@github.com:22/Acme/App.git'],
  ['https://github.com/acme/app', 'https://me@corp.example:synthetic-secret@github.com/acme/app'],
  ['https://ghe.example/acme/app', 'git@ghe.example:acme/app.git'],
  ['https://ghe.example/acme/app', 'https://ghe.example:443/acme/app.git?x=1'],
  ['https://ghe.example/acme/app', 'https://ghe.example/acme/app.git#x'],
  ['ssh://git@[::1]/acme/app', 'git@[::1]:acme/app.git'],
  ['s3://bucket/app', 's3://key:synthetic-secret@bucket/app.git'],
])('%s and %s are one project', async (a, b) => {
  expect(await remoteIdentity(b, {})).toBe(await remoteIdentity(a, {}));
});

test.each([
  ['https://ghe.example/acme/app', 'ssh://git@ghe.example:2222/acme/app'],
  ['ssh://git@ghe.example:2222/acme/app', 'ssh://git@ghe.example:2223/acme/app'],
  ['ssh://git@ghe.example/acme/app#staging.git', 'ssh://git@ghe.example/acme/app#prod.git'],
  ['https://u:a#synthetic-secret@ghe.example/acme/app', 'https://u:b#x@ghe.example/acme/app'],
])('%s and %s are separate projects', async (a, b) => {
  const identity = await remoteIdentity(a, {});
  expect(identity).not.toBe(await remoteIdentity(b, {}));
  expect(identity).not.toContain('synthetic-secret');
});

test('a declared alias is its forge host, and an undeclared port stays another server', async () => {
  const aliases = { 'ssh.github.com:443': 'github.com' };
  const { source } = await fixture();
  const url = (port: number): string => `ssh://git@ssh.github.com:${String(port)}/owner/repo.git`;
  execFileSync('git', ['-C', source, 'init', '-q']);
  execFileSync('git', ['-C', source, 'remote', 'add', 'origin', url(443)]);
  const project = {
    id: 'aliased',
    kind: 'repo' as const,
    name: 'owner/repo',
    repository_url: url(443),
    default_cwd: source,
    storage_key: null,
    created_at: new Date(0),
  };
  await assertCheckoutRemote(source, remote, aliases);
  expect((await findRemoteOwner([project], remote, aliases))?.id).toBe('aliased');

  execFileSync('git', ['-C', source, 'remote', 'set-url', 'origin', url(2222)]);
  await expect(assertCheckoutRemote(source, remote, aliases)).rejects.toThrow(
    'Cannot verify checkout ownership'
  );
  const other = { ...project, repository_url: url(2222) };
  expect(await findRemoteOwner([other], remote, aliases)).toBeNull();
});

test('a checkout is missing only when its path is not found', async () => {
  const { root, source } = await fixture();
  expect(await isCheckoutMissing(source)).toBe(false);
  expect(await isCheckoutMissing(join(root, 'removed'))).toBe(true);

  // An unmounted volume, whether its mount point stays as an empty directory or goes:
  // indistinguishable from a deletion, so missing too, and the refusal says to mount it.
  const mountPoint = join(root, 'volume');
  const checkout = join(mountPoint, 'repo');
  await mkdir(checkout, { recursive: true });
  await rename(mountPoint, join(root, 'unmounted'));
  expect(await isCheckoutMissing(checkout)).toBe(true);
  await mkdir(mountPoint);
  expect(await isCheckoutMissing(checkout)).toBe(true);
});

// A path beneath a regular file gives ENOTDIR here; Windows answers ENOENT, as for any missing path.
test.skipIf(process.platform === 'win32')(
  'a checkout that cannot be inspected is not reported missing',
  async () => {
    const { root } = await fixture();
    await writeFile(join(root, 'file'), '');
    expect(await isCheckoutMissing(join(root, 'file', 'repo'))).toBe(false);
  }
);
