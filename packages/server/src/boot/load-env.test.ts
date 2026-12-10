import { expect, test } from 'bun:test';
import { copyFileSync, mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { trackTempRoots } from '@archon/paths/test-utils';

const trackTempRoot = trackTempRoots();
const repoRoot = resolve(import.meta.dir, '..', '..', '..', '..');

/**
 * Start the real source boot entry from the root of a scratch checkout, the way
 * `bun run dev` starts at the Archon checkout root: the root carries a copy of the real
 * `bunfig.toml` and Bun's dotenv autoload is not disabled on the command line. Bun's
 * autoload runs before any entry code, so this one launch stands for every source entry
 * point started at the root. The OS home and the exported ARCHON_HOME hold different App IDs.
 */
async function bootAtScratchRoot(
  checkoutFiles: Record<string, string>,
  nodeEnv?: string
): Promise<{ exitCode: number; stdout: string; stderr: string; installEnv: string }> {
  const root = trackTempRoot(mkdtempSync(join(tmpdir(), 'archon-server-load-env-')));
  const checkout = join(root, 'checkout');
  const bootDir = join(checkout, 'packages', 'server', 'src', 'boot');
  mkdirSync(bootDir, { recursive: true });
  copyFileSync(join(import.meta.dir, 'load-env.ts'), join(bootDir, 'load-env.ts'));
  copyFileSync(join(repoRoot, 'bunfig.toml'), join(checkout, 'bunfig.toml'));
  symlinkSync(join(repoRoot, 'node_modules'), join(checkout, 'node_modules'), 'dir');
  writeFileSync(
    join(checkout, 'boot.ts'),
    `await import('./packages/server/src/boot/load-env.ts');
console.log(JSON.stringify({
  home: process.env.ARCHON_HOME,
  app: process.env.GITHUB_APP_ID,
  clientId: process.env.GITHUB_APP_CLIENT_ID,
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
      ...(nodeEnv ? { NODE_ENV: nodeEnv } : {}),
    },
    stdout: 'pipe',
    stderr: 'pipe',
  });
  const [exitCode, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  return { exitCode, stdout, stderr, installEnv: join(installHome, '.env') };
}

test.each([
  ['test', 'test'],
  ['unset', undefined],
])(
  'a source boot at the checkout root reads only the checkout .env (NODE_ENV %s)',
  async (_label, nodeEnv) => {
    const autoloaded = 'ARCHON_HOME=/elsewhere\nGITHUB_APP_ID=3333\nGITHUB_APP_CLIENT_ID=3333\n';
    const { exitCode, stdout } = await bootAtScratchRoot(
      {
        '.env': 'TEST_DEV_SETTING=1\n',
        '.env.test': autoloaded,
        '.env.local': autoloaded,
        '.env.development': autoloaded,
      },
      nodeEnv
    );
    expect(exitCode).toBe(0);
    const env = JSON.parse(stdout);
    expect(env).toMatchObject({ app: '1111', dev: '1' });
    expect(env.home).toEndWith('install-home');
    expect(env.clientId).toBeUndefined();
  }
);

test('a source boot refuses a checkout .env that names a GitHub App key', async () => {
  const { exitCode, stderr, installEnv } = await bootAtScratchRoot({
    '.env': 'TEST_DEV_SETTING=1\nGITHUB_APP_ID=3333\n',
  });
  expect(exitCode).toBe(1);
  expect(stderr).toContain('.env sets GITHUB_APP_ID');
  expect(stderr).toContain(installEnv);
});
