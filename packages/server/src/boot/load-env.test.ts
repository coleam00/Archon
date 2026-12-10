import { expect, test } from 'bun:test';
import { copyFileSync, mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { trackTempRoots } from '@archon/paths/test-utils';

const trackTempRoot = trackTempRoots();
const repoRoot = resolve(import.meta.dir, '..', '..', '..', '..');

/**
 * Run the real source boot entry from a scratch checkout: the entry is copied to the same
 * place in a scratch tree, so it resolves that tree as its Archon checkout. The OS home
 * and the exported ARCHON_HOME each hold a different App ID.
 */
async function bootFromScratchCheckout(
  checkoutFiles: Record<string, string>
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  const root = trackTempRoot(mkdtempSync(join(tmpdir(), 'archon-server-load-env-')));
  const checkout = join(root, 'checkout');
  const bootDir = join(checkout, 'packages', 'server', 'src', 'boot');
  mkdirSync(bootDir, { recursive: true });
  copyFileSync(join(import.meta.dir, 'load-env.ts'), join(bootDir, 'load-env.ts'));
  symlinkSync(join(repoRoot, 'node_modules'), join(checkout, 'node_modules'), 'dir');
  for (const [file, content] of Object.entries(checkoutFiles)) {
    writeFileSync(join(checkout, file), content);
  }
  const osHome = join(root, 'os-home');
  const installHome = join(root, 'install-home');
  const cwd = join(root, 'cwd');
  for (const dir of [join(osHome, '.archon'), installHome, cwd])
    mkdirSync(dir, { recursive: true });
  writeFileSync(join(osHome, '.archon', '.env'), 'GITHUB_APP_ID=2222\n');
  writeFileSync(join(installHome, '.env'), 'GITHUB_APP_ID=1111\n');

  const child = Bun.spawn(
    [
      process.execPath,
      '--no-env-file',
      '-e',
      `await import(${JSON.stringify(join(bootDir, 'load-env.ts'))});
      console.log(JSON.stringify({
        home: process.env.ARCHON_HOME,
        app: process.env.GITHUB_APP_ID,
        dev: process.env.TEST_DEV_SETTING,
      }));`,
    ],
    {
      cwd,
      env: { PATH: process.env.PATH, HOME: osHome, USERPROFILE: osHome, ARCHON_HOME: installHome },
      stdout: 'pipe',
      stderr: 'pipe',
    }
  );
  const [exitCode, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  return { exitCode, stdout, stderr };
}

test('source boot keeps the exported Archon home and fills checkout development settings', async () => {
  const { exitCode, stdout } = await bootFromScratchCheckout({ '.env': 'TEST_DEV_SETTING=1\n' });
  expect(exitCode).toBe(0);
  expect(JSON.parse(stdout)).toMatchObject({ app: '1111', dev: '1' });
  expect(JSON.parse(stdout).home).toEndWith('install-home');
});

test('source boot refuses a checkout env file that names a GitHub App key', async () => {
  const { exitCode, stderr } = await bootFromScratchCheckout({
    '.env': 'TEST_DEV_SETTING=1\n',
    '.env.local': 'GITHUB_APP_ID=3333\n',
  });
  expect(exitCode).toBe(1);
  expect(stderr).toContain('.env.local sets GITHUB_APP_ID');
});
