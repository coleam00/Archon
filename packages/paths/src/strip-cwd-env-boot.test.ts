import { expect, test } from 'bun:test';
import { cpSync, mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { trackTempRoots } from './test-utils';

const trackTempRoot = trackTempRoots();
const repoRoot = resolve(import.meta.dir, '..', '..', '..');

/**
 * Run the boot module the way a source CLI starts: the scratch checkout holds a copy of
 * `packages/paths/src`, so the module finds the scratch root as its checkout, and the child
 * runs there with Bun's dotenv autoload on. ARCHON_HOME and GITHUB_APP_ID are exported.
 */
async function bootAtScratchRoot(
  checkoutFiles: Record<string, string>,
  nodeEnv?: string
): Promise<{ exitCode: number; stdout: string; stderr: string; checkout: string }> {
  const root = trackTempRoot(mkdtempSync(join(tmpdir(), 'archon-boot-checkout-')));
  const checkout = join(root, 'checkout');
  cpSync(import.meta.dir, join(checkout, 'packages', 'paths', 'src'), {
    recursive: true,
    filter: source => !source.endsWith('.test.ts'),
  });
  const packageModules = join('packages', 'paths', 'node_modules');
  symlinkSync(join(repoRoot, packageModules), join(checkout, packageModules), 'dir');
  writeFileSync(
    join(checkout, 'boot.ts'),
    `import './packages/paths/src/strip-cwd-env-boot.ts';
console.log(JSON.stringify({
  home: process.env.ARCHON_HOME,
  app: process.env.GITHUB_APP_ID,
  dev: process.env.TEST_DEV_SETTING ?? null,
}));
`
  );
  for (const [file, content] of Object.entries(checkoutFiles)) {
    writeFileSync(join(checkout, file), content);
  }
  const home = join(root, 'home');
  mkdirSync(home);
  const child = Bun.spawn([process.execPath, 'boot.ts'], {
    cwd: checkout,
    env: {
      PATH: process.env.PATH,
      HOME: home,
      USERPROFILE: home,
      ARCHON_HOME: join(root, 'install-home'),
      GITHUB_APP_ID: '1111',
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
  return { exitCode, stdout, stderr, checkout };
}

test.each([
  ['.env', 'GITHUB_APP_ID', undefined],
  ['.env.local', 'GITHUB_APP_ID', undefined],
  ['.env.test', 'ARCHON_HOME', 'test'],
  ['.envrc', 'GITHUB_APP_ID', undefined],
  ['.env.review-fixture', 'GITHUB_APP_ID', undefined],
])('a source boot refuses a checkout %s that sets %s', async (file, key, nodeEnv) => {
  const { exitCode, stderr, checkout } = await bootAtScratchRoot(
    { [file]: `${key}=/from-checkout\n` },
    nodeEnv
  );
  expect(exitCode).toBe(1);
  expect(stderr).toContain(`${join(checkout, file)} sets ${key}.`);
  expect(stderr).toContain('move them to your install env');
});

test('a source boot keeps exported install keys when no checkout env file names them', async () => {
  const { exitCode, stdout } = await bootAtScratchRoot({ '.env': 'TEST_DEV_SETTING=1\n' });
  expect(exitCode).toBe(0);
  const env = JSON.parse(stdout);
  expect(env.app).toBe('1111');
  expect(env.home).toEndWith('install-home');
  // A CLI started at the checkout root does not take its development settings: the strip
  // keeps the CWD's .env keys out, as on dev. Only the source server fills them.
  expect(env.dev).toBeNull();
});
