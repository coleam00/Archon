import { expect, test } from 'bun:test';
import { copyFileSync, cpSync, mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { trackTempRoots } from '@archon/paths/test-utils';

const trackTempRoot = trackTempRoots();
const repoRoot = resolve(import.meta.dir, '..', '..', '..', '..');

/**
 * Start the source server's env boot from the root of a scratch checkout: the boot module
 * from a copy of `packages/paths/src`, then a copy of the real `load-env.ts`, so both find
 * the scratch root as their checkout. Bun's dotenv autoload stays on. Each source holds its
 * own App ID: the exported ARCHON_HOME's `.env` 1111, the OS home's `.archon/.env` 2222,
 * the shell 4444. The install file overrides the shell, so 1111 proves it was read.
 */
async function serverBootAtScratchRoot(
  checkoutFiles: Record<string, string>
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  const root = trackTempRoot(mkdtempSync(join(tmpdir(), 'archon-server-load-env-')));
  const checkout = join(root, 'checkout');
  cpSync(join(repoRoot, 'packages', 'paths', 'src'), join(checkout, 'packages', 'paths', 'src'), {
    recursive: true,
    filter: source => !source.endsWith('.test.ts'),
  });
  const bootDir = join(checkout, 'packages', 'server', 'src', 'boot');
  mkdirSync(bootDir, { recursive: true });
  copyFileSync(join(import.meta.dir, 'load-env.ts'), join(bootDir, 'load-env.ts'));
  for (const pkg of ['paths', 'server']) {
    const packageModules = join('packages', pkg, 'node_modules');
    symlinkSync(join(repoRoot, packageModules), join(checkout, packageModules), 'dir');
  }
  writeFileSync(
    join(checkout, 'boot.ts'),
    `import './packages/paths/src/strip-cwd-env-boot.ts';
await import('./packages/server/src/boot/load-env.ts');
console.log(JSON.stringify({
  home: process.env.ARCHON_HOME,
  app: process.env.GITHUB_APP_ID,
  dev: process.env.TEST_DEV_SETTING,
}));
`
  );
  for (const [file, content] of Object.entries(checkoutFiles)) {
    writeFileSync(join(checkout, file), content);
  }
  const osHome = join(root, 'os-home');
  const installHome = join(root, 'install-home');
  for (const dir of [join(osHome, '.archon'), installHome]) mkdirSync(dir, { recursive: true });
  writeFileSync(join(osHome, '.archon', '.env'), 'GITHUB_APP_ID=2222\n');
  writeFileSync(join(installHome, '.env'), 'GITHUB_APP_ID=1111\n');

  const child = Bun.spawn([process.execPath, 'boot.ts'], {
    cwd: checkout,
    env: {
      PATH: process.env.PATH,
      HOME: osHome,
      USERPROFILE: osHome,
      ARCHON_HOME: installHome,
      GITHUB_APP_ID: '4444',
    },
    stdout: 'pipe',
    stderr: 'pipe',
  });
  const [exitCode, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  return { exitCode, stdout, stderr };
}

test('the source server keeps the install App and fills checkout development settings', async () => {
  const { exitCode, stdout } = await serverBootAtScratchRoot({ '.env': 'TEST_DEV_SETTING=1\n' });
  expect(exitCode).toBe(0);
  const env = JSON.parse(stdout);
  expect(env).toMatchObject({ app: '1111', dev: '1' });
  expect(env.home).toEndWith('install-home');
});

test('the source server refuses a checkout .env.local that sets a GitHub App key', async () => {
  const { exitCode, stderr } = await serverBootAtScratchRoot({
    '.env': 'TEST_DEV_SETTING=1\n',
    '.env.local': 'GITHUB_APP_ID=3333\n',
  });
  expect(exitCode).toBe(1);
  expect(stderr).toContain('.env.local sets GITHUB_APP_ID.');
});
