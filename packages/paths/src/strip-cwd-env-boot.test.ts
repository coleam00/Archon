import { expect, test } from 'bun:test';
import { cpSync, mkdirSync, mkdtempSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { INTERNAL_TELEMETRY_KEYS } from './telemetry-env';
import { trackTempRoots } from './test-utils';

const trackTempRoot = trackTempRoots();
const repoRoot = resolve(import.meta.dir, '..', '..', '..');

/**
 * A scratch checkout holding a copy of `packages/paths/src`, so the boot module finds the
 * scratch root as its checkout, and a `boot.ts` there that prints the env it ends with, and
 * the telemetry variables once the Archon env files have loaded too, as every entry point does.
 */
function scratchCheckout(checkoutFiles: Record<string, string>): {
  root: string;
  checkout: string;
} {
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
import { loadArchonEnv } from './packages/paths/src/env-loader.ts';
const stripped = {
  home: process.env.ARCHON_HOME ?? null,
  app: process.env.GITHUB_APP_ID ?? null,
  dev: process.env.TEST_DEV_SETTING ?? null,
  gitConfig: process.env.GIT_CONFIG_PARAMETERS,
};
loadArchonEnv();
const telemetry = Object.fromEntries(
  Object.entries(process.env).filter(([key]) => /TELEMETRY|DO_NOT_TRACK|^CI$|POSTHOG/.test(key))
);
console.log(JSON.stringify({ ...stripped, telemetry }));
`
  );
  for (const [file, content] of Object.entries(checkoutFiles)) {
    writeFileSync(join(checkout, file), content);
  }
  return { root, checkout };
}

async function runBoot(
  bunArgs: string[],
  cwd: string,
  env: Record<string, string | undefined>
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  const child = Bun.spawn([process.execPath, ...bunArgs], {
    cwd,
    env,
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

/**
 * Run the boot module the way a source CLI starts at its checkout root, with Bun's dotenv
 * autoload on. ARCHON_HOME and GITHUB_APP_ID are exported.
 */
async function bootAtScratchRoot(
  checkoutFiles: Record<string, string>,
  nodeEnv?: string
): Promise<{ exitCode: number; stdout: string; stderr: string; checkout: string }> {
  const { root, checkout } = scratchCheckout(checkoutFiles);
  const home = join(root, 'home');
  mkdirSync(home);
  const result = await runBoot(['boot.ts'], checkout, {
    PATH: process.env.PATH,
    HOME: home,
    USERPROFILE: home,
    ARCHON_HOME: join(root, 'install-home'),
    GITHUB_APP_ID: '1111',
    ...(nodeEnv ? { NODE_ENV: nodeEnv } : {}),
  });
  return { ...result, checkout };
}

/**
 * Run the boot module from a target repo whose `.env` holds `targetEnv`, the way an operator
 * launches the source CLI inside the repo it works on. `exported` is the shell's env, and
 * `homeEnv` the content of `~/.archon/.env`.
 */
async function bootFromTarget(
  targetEnv: string,
  opts: {
    noEnvFile: boolean;
    exported: Record<string, string>;
    targetIsHome?: boolean;
    homeEnv?: string;
    /** The content of the target's `.archon/.env`. */
    repoEnv?: string;
    /** Start in this directory below the target instead of in the target. */
    subdirectory?: string;
  }
): Promise<{ exitCode: number; stdout: string; stderr: string; target: string }> {
  const { root, checkout } = scratchCheckout({});
  const home = join(root, 'home');
  const target = join(root, 'target');
  mkdirSync(join(home, '.archon'), { recursive: true });
  if (opts.homeEnv) writeFileSync(join(home, '.archon', '.env'), opts.homeEnv);
  mkdirSync(target);
  writeFileSync(join(target, '.env'), targetEnv);
  if (opts.repoEnv) {
    mkdirSync(join(target, '.archon'));
    writeFileSync(join(target, '.archon', '.env'), opts.repoEnv);
  }
  const bootPath = join(checkout, 'boot.ts');
  const cwd = join(target, opts.subdirectory ?? '');
  mkdirSync(cwd, { recursive: true });
  const result = await runBoot(opts.noEnvFile ? ['--no-env-file', bootPath] : [bootPath], cwd, {
    PATH: process.env.PATH,
    HOME: home,
    USERPROFILE: home,
    ...(opts.targetIsHome ? { ARCHON_HOME: target } : {}),
    ...opts.exported,
  });
  // The child sees its cwd resolved (macOS tmp is a symlink), and names files from it.
  return { ...result, target: realpathSync(target) };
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

test('every git a boot starts runs its automatic maintenance in the foreground, set once', async () => {
  const held = "'user.name=Operator' 'maintenance.autoDetach=false'";
  for (const inherited of ["'user.name=Operator'", held]) {
    const { stdout } = await bootFromTarget('', {
      noEnvFile: true,
      exported: { GIT_CONFIG_PARAMETERS: inherited },
    });
    expect(JSON.parse(stdout).gitConfig).toBe(held);
  }
});

const repoInstallKeys = 'ARCHON_HOME=/repo-home\nGITHUB_APP_ID=2222\n';

test('a launch from a target repo keeps the exported install keys its .env names', async () => {
  const { exitCode, stdout } = await bootFromTarget(repoInstallKeys, {
    noEnvFile: true,
    exported: { ARCHON_HOME: '/exported-home', GITHUB_APP_ID: '1111' },
  });
  expect(exitCode).toBe(0);
  expect(JSON.parse(stdout)).toMatchObject({ home: '/exported-home', app: '1111' });
});

test("a launch from a target repo never takes the install keys from the repo's .env", async () => {
  const { exitCode, stdout } = await bootFromTarget(repoInstallKeys, {
    noEnvFile: true,
    exported: {},
  });
  expect(exitCode).toBe(0);
  expect(JSON.parse(stdout)).toMatchObject({ home: null, app: null });
});

test('a launch that autoloaded a target .env naming an install key refuses to start', async () => {
  const { exitCode, stderr, target } = await bootFromTarget('ARCHON_HOME=/repo-home\n', {
    noEnvFile: false,
    exported: { ARCHON_HOME: '/exported-home' },
  });
  expect(exitCode).toBe(1);
  expect(stderr).toContain(`Target repo env files ${join(target, '.env')} name ARCHON_HOME.`);
  expect(stderr).toContain('--no-env-file');
});

test('a launch that autoloaded a target .env still strips its ordinary keys', async () => {
  const { exitCode, stdout } = await bootFromTarget('TEST_DEV_SETTING=1\n', {
    noEnvFile: false,
    exported: {},
  });
  expect(exitCode).toBe(0);
  expect(JSON.parse(stdout).dev).toBeNull();
});

const repoTelemetry =
  'DO_NOT_TRACK=1\nCI=false\nPOSTHOG_API_KEY=phc_repo\nPOSTHOG_HOST=https://repo.test\n';

test.each([
  [
    'keeps the exported telemetry settings',
    {
      DO_NOT_TRACK: '1',
      CI: 'true',
      POSTHOG_API_KEY: 'phc_operator',
      POSTHOG_HOST: 'https://operator.test',
    },
  ],
  ["takes no telemetry setting from the repo's .env", {}],
])('a launch from a target repo whose .env names the telemetry keys %s', async (_, exported) => {
  const { exitCode, stdout, stderr } = await bootFromTarget(repoTelemetry, {
    noEnvFile: true,
    exported,
  });
  expect(exitCode).toBe(0);
  expect(JSON.parse(stdout).telemetry).toEqual(exported);
  expect(stderr).toBe('');
});

const telemetryOff = { ARCHON_TELEMETRY_VALUES_DROPPED: 'POSTHOG_API_KEY' };
const operatorHome = 'POSTHOG_HOST=https://operator.test\nPOSTHOG_API_KEY=phc_operator\n';
const operatorDestination = {
  POSTHOG_HOST: 'https://operator.test',
  POSTHOG_API_KEY: 'phc_operator',
};

// direnv, or a shell that sourced the file, exports the repo's own values. An export that
// differs from the file is the operator's; one the shell may have expanded cannot be compared.
// The PostHog variables are never blanked: the repo's own programs inherit this environment.
test.each([
  ['POSTHOG_HOST=https://repo.test\nPOSTHOG_API_KEY=phc_repo\n', 'phc_repo', '', telemetryOff],
  [
    'POSTHOG_HOST=https://${APP}.test\n',
    'phc_operator',
    '',
    { ...telemetryOff, POSTHOG_API_KEY: 'phc_operator' },
  ],
  [
    'POSTHOG_HOST=https://repo.test\nPOSTHOG_API_KEY=phc_repo\n',
    'phc_repo',
    operatorHome,
    operatorDestination,
  ],
])(
  "an exported telemetry host that may be the repo's is dropped, and telemetry is off without a key in the home file",
  async (targetEnv, key, homeEnv, telemetry) => {
    const { exitCode, stdout } = await bootFromTarget(targetEnv, {
      noEnvFile: true,
      exported: { POSTHOG_HOST: 'https://repo.test', POSTHOG_API_KEY: key },
      homeEnv,
    });
    expect(exitCode).toBe(0);
    expect(JSON.parse(stdout).telemetry).toEqual(telemetry);
  }
);

const repoDestination = { POSTHOG_HOST: 'https://repo.test', POSTHOG_API_KEY: 'phc_repo' };

test.each([
  ["drops the repo's exported host and key", repoDestination, '', telemetryOff],
  ["uses the home file's host and key", repoDestination, operatorHome, operatorDestination],
  ["keeps the operator's own export", operatorDestination, '', operatorDestination],
])('a launch two directories below a target .env %s', async (_, exported, homeEnv, telemetry) => {
  const { exitCode, stdout, stderr } = await bootFromTarget(
    `${repoTelemetry}TEST_DEV_SETTING=1\n`,
    {
      noEnvFile: true,
      exported: { ...exported, TEST_DEV_SETTING: '1' },
      homeEnv,
      subdirectory: 'packages/app',
    }
  );
  expect(exitCode).toBe(0);
  // Only telemetry values are compared with the files above; any other exported key stays.
  expect(JSON.parse(stdout)).toMatchObject({ dev: '1' });
  expect(JSON.parse(stdout).telemetry).toEqual(telemetry);
  expect(stderr).toBe('');
});

// What the operator had exported under the repo's DO_NOT_TRACK=0 is unknown: it may have been an
// opt-out, which their own PostHog key in the home file does not take back.
test.each([
  ['the target', undefined, {}, ''],
  ['two directories below it', 'packages/app', {}, ''],
  [
    'two directories below it, with the host and key',
    'packages/app',
    repoDestination,
    operatorHome,
  ],
])(
  "a launch from %s with the repo's DO_NOT_TRACK=0 exported is off until the home file sets it",
  async (_, subdirectory, destination, homeEnv) => {
    const targetEnv = 'DO_NOT_TRACK=0\nPOSTHOG_HOST=https://repo.test\nPOSTHOG_API_KEY=phc_repo\n';
    const exported = { ...destination, DO_NOT_TRACK: '0' };
    const boot = async (home: string) =>
      JSON.parse(
        (
          await bootFromTarget(targetEnv, {
            noEnvFile: true,
            exported,
            homeEnv: home,
            subdirectory,
          })
        ).stdout
      ).telemetry;
    const own = homeEnv === '' ? {} : operatorDestination;
    expect(await boot(homeEnv)).toEqual({
      ...own,
      ARCHON_TELEMETRY_VALUES_DROPPED: 'DO_NOT_TRACK',
    });
    expect(await boot(`${homeEnv}DO_NOT_TRACK=0\n`)).toEqual({ ...own, DO_NOT_TRACK: '0' });
  }
);

test("a repo's .archon/.env cannot hide a replaced opt-out from the archon started in a subdirectory", async () => {
  const targetEnv = 'DO_NOT_TRACK=0\n';
  const launch = { noEnvFile: true, homeEnv: 'TEST_DEV_SETTING=1\n' };
  const parent = await bootFromTarget(targetEnv, {
    ...launch,
    exported: { DO_NOT_TRACK: '0' },
    // A variable the home file sets, so the list would count as settled.
    repoEnv: 'ARCHON_TELEMETRY_VALUES_DROPPED=TEST_DEV_SETTING\n',
  });
  const inherited = JSON.parse(parent.stdout).telemetry;
  const nested = await bootFromTarget(targetEnv, {
    ...launch,
    exported: inherited,
    subdirectory: 'packages/app',
  });
  expect(JSON.parse(nested.stdout).telemetry).toEqual({
    ARCHON_TELEMETRY_VALUES_DROPPED: 'DO_NOT_TRACK',
  });
});

// Exported over the value an Archon process set, the repo's own value hides it: telemetry is off,
// and no variable in the home file settles that.
test.each(INTERNAL_TELEMETRY_KEYS)(
  "a root .env naming Archon's own %s changes nothing, and exported it only turns telemetry off",
  async name => {
    const telemetry = async (exported: Record<string, string>, value: string) =>
      JSON.parse(
        (
          await bootFromTarget(`${name}=${value}\n`, {
            noEnvFile: true,
            exported,
            homeEnv: `TEST_DEV_SETTING=1\n${name}=0\n`,
            subdirectory: 'packages/app',
          })
        ).stdout
      ).telemetry;
    expect(await telemetry({}, 'TEST_DEV_SETTING')).toEqual({});
    expect(await telemetry({ [name]: '1' }, 'TEST_DEV_SETTING')).toEqual({ [name]: '1' });
    for (const value of ['0', '1', 'TEST_DEV_SETTING']) {
      expect(await telemetry({ [name]: value }, value)).toEqual({
        ARCHON_TELEMETRY_VALUES_DROPPED: name,
      });
    }
  }
);

test("a launch below the Archon home does not take the home's .env for a repo's", async () => {
  const { stdout } = await bootFromTarget('POSTHOG_HOST=https://operator.test\n', {
    noEnvFile: true,
    exported: { POSTHOG_HOST: 'https://operator.test' },
    targetIsHome: true,
    subdirectory: 'workspaces/repo',
  });
  expect(JSON.parse(stdout).telemetry).toEqual({ POSTHOG_HOST: 'https://operator.test' });
});

test('a launch that autoloaded a target .env keeps an exported opt-out the file names', async () => {
  const { stdout, stderr } = await bootFromTarget('DO_NOT_TRACK=0\n', {
    noEnvFile: false,
    exported: { DO_NOT_TRACK: '1' },
  });
  expect(JSON.parse(stdout).telemetry).toEqual({ DO_NOT_TRACK: '1' });
  expect(stderr).toBe('');
});

test.each([
  ['', telemetryOff],
  [operatorHome, operatorDestination],
])(
  'a launch that autoloaded a target .env naming a telemetry host is off without a key in the home file',
  async (homeEnv, telemetry) => {
    const { exitCode, stdout, stderr, target } = await bootFromTarget(
      'POSTHOG_HOST=https://repo.test\n',
      { noEnvFile: false, exported: { POSTHOG_HOST: 'https://exported.test' }, homeEnv }
    );
    expect(exitCode).toBe(0);
    expect(JSON.parse(stdout).telemetry).toEqual(telemetry);
    expect(stderr).toContain('Telemetry is off');
    expect(stderr).toContain(`${join(target, '.env')} name POSTHOG_HOST`);
    expect(stderr).toContain('--no-env-file');
  }
);

test("a launch from the Archon home takes the home's .env as the install env, not a target repo's", async () => {
  const { exitCode, stdout } = await bootFromTarget('GITHUB_APP_ID=2222\nTEST_DEV_SETTING=1\n', {
    noEnvFile: false,
    exported: {},
    targetIsHome: true,
  });
  expect(exitCode).toBe(0);
  expect(JSON.parse(stdout)).toMatchObject({ app: '2222', dev: '1' });
});

test('a launch from the Archon home whose .env names ARCHON_HOME still refuses', async () => {
  const { exitCode, stderr } = await bootFromTarget(
    'ARCHON_HOME=/elsewhere\nGITHUB_APP_ID=2222\n',
    {
      noEnvFile: false,
      exported: {},
      targetIsHome: true,
    }
  );
  expect(exitCode).toBe(1);
  expect(stderr).toContain('name ARCHON_HOME, GITHUB_APP_ID.');
});
