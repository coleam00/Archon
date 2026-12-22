// `bun test` preload for the repo root and every package with tests (enforced by
// scripts/bun-test-command.test.ts). Bun reads bunfig.toml only from the cwd, so each
// of them registers this file itself.
import { afterAll, afterEach } from 'bun:test';
import { mkdtempSync, realpathSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { getArchonHome } from '@archon/paths/archon-paths';
import '@archon/paths/test-process-preload';
import { NETWORK_GUARD_ENV, takeNetworkViolations } from '@archon/paths/network-guard';
import {
  GH_DOTCOM_TOKEN_KEYS,
  GH_ENTERPRISE_TOKEN_KEYS,
  GIT_CREDENTIAL_ENV_KEY,
  GIT_CREDENTIAL_PORT_ENV,
  GITHUB_APP_CREDENTIAL_KEYS,
} from '@archon/paths/github-token-env';
import { nestedSessionMarkerKeys } from '@archon/paths/strip-cwd-env';
import { removeTempTree } from '@archon/paths/test-utils';
import { installTestHomeGuard } from '@archon/paths/test-home-guard';
import { NO_AUTO_MAINTENANCE } from './bun-test-command';

// Tests never send telemetry. A test that covers telemetry re-enables it in its own
// child env.
process.env.ARCHON_TELEMETRY_DISABLED ??= '1';

/**
 * The ARCHON_HOME every test process starts with, in place of the one it inherited.
 * A suite that points ARCHON_HOME at its own scratch directory restores this value in
 * its cleanup, so work still running after that cleanup (a timed-out test's, say) and
 * reopening the database lands here, never in the operator's real home (#3979).
 * Children a test spawns inherit it too, unless the test gives them a home of its own.
 * An inherited DATABASE_URL would send that reopen to the operator's PostgreSQL instead;
 * a test that needs PostgreSQL sets its own scratch URL.
 */
// The operator's real home and Archon home, captured before anything below changes them, for
// the removal guard. `homedir()` is Bun's startup home here: the guard is not installed yet.
// getArchonHome, not ARCHON_HOME alone: in an agent node's shell ARCHON_HOME is blank and the
// install's home is carried in ARCHON_INSTALL_HOME, so that is the home to protect.
const realHome = homedir();
const realArchonHome = getArchonHome();
const testArchonHome = mkdtempSync(join(tmpdir(), 'archon-test-home-'));
process.env.ARCHON_HOME = testArchonHome;
// A suite run from an agent node's shell inherits the install's home in ARCHON_INSTALL_HOME.
// Tests that unset ARCHON_HOME expect the default, and no test process acts on the install.
// '' for the reason given below.
process.env.ARCHON_INSTALL_HOME = '';
// `~` is a scratch home too, for this process and every child that inherits its env: code
// that finds the home through HOME or os.homedir() instead of getArchonHome() lands there.
// Its own directory, so files a tool writes under `~` never show up in ARCHON_HOME.
const testUserHome = mkdtempSync(join(tmpdir(), 'archon-test-user-home-'));
process.env.HOME = testUserHome;
if (process.platform === 'win32') process.env.USERPROFILE = testUserHome;
// Removing a path in the real home throws, with the stack of the call that tried. The temp
// directory (inside the home on Windows) and this checkout (inside ~/.archon on a factory
// machine) stay removable: tests create their trees there.
// Each root also as it lies on disk, since the guard checks a path both ways.
const withOnDisk = (paths: string[]): string[] => [
  ...new Set(
    paths.flatMap(path => {
      try {
        return [resolve(path), realpathSync(path)];
      } catch {
        return [resolve(path)];
      }
    })
  ),
];
installTestHomeGuard({
  protectedRoots: withOnDisk([realHome, realArchonHome]),
  allowedRoots: withOnDisk([tmpdir(), resolve(import.meta.dir, '..')]),
});
process.env.DATABASE_URL = '';
// getArchonHome() lets Docker detection override ARCHON_HOME, which would point a test
// run inside the Archon container at the container's real /.archon.
process.env.ARCHON_DOCKER = '';
process.env.WORKSPACE_PATH = '';
// A suite run inside an Archon node, or a detached executor, inherits that run's
// identity, and a CLI command or server boot under test would act as the outer run
// (carriesRunGitHubIdentity). A test of a node's call sets its own.
process.env.WORKFLOW_ID = '';
process.env.ARCHON_RUN_GITHUB_IDENTITY = '';
process.env.ARCHON_NODE_EXECUTION = '';
// Inside an Archon node GIT_CONFIG_PARAMETERS resets every credential helper and names the
// run's own, so a test's git child would ignore the test's config and reach the run's real
// GitHub credential (#7631). The harness's entry replaces it rather than blanking it:
// bunTestEnv says why automatic maintenance stays off. GIT_CONFIG_COUNT is git's other
// channel for command-scoped config; '' for the reason given below.
process.env.GIT_CONFIG_PARAMETERS = NO_AUTO_MAINTENANCE;
process.env.GIT_CONFIG_COUNT = '';
// The node's env also carries the engine's git credential and the source's port. With both
// set, engineGitEnv probes the checkout's helper config before every engine git call, a
// path CI never takes. A test of that path sets its own; '' for the reason given below.
process.env[GIT_CREDENTIAL_ENV_KEY] = '';
process.env[GIT_CREDENTIAL_PORT_ENV] = '';
// An operator's shell, or the Archon node a suite runs in, can name a real sources file.
// `workflow wake`, `trigger check`, the wake-schedule install and a server boot would then
// observe the operator's tracker with the operator's credentials (#6124). A test that
// covers observation sets its own fixture file. '' rather than delete: a Bun child's .env
// loading would restore a deleted key.
process.env.ARCHON_WEBHOOK_SOURCES = '';
// An operator's GitHub App or PAT would make every host start refuse (an App next to a PAT
// is a selectGitHubAuthMode conflict) or act on GitHub with real credentials. The private
// key keys count: a leftover key path without its App id fails the App config load. A test
// of GitHub auth sets its own values; '' for the same reason as above.
for (const key of [
  ...GITHUB_APP_CREDENTIAL_KEYS,
  ...GH_DOTCOM_TOKEN_KEYS,
  ...GH_ENTERPRISE_TOKEN_KEYS,
]) {
  process.env[key] = '';
}
// A suite run from a Claude Code session inherits that session's markers, such as
// CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST=1, and a provider subprocess env built from process.env
// would carry them. The entry points delete them at boot (strip-cwd-env-boot), which tests do
// not run. '' for the same reason as above.
for (const key of nestedSessionMarkerKeys()) {
  process.env[key] = '';
}
// isDocker() owns the signal list; fail the process rather than run against a home
// it would override.
if (getArchonHome() !== testArchonHome) {
  throw new Error(
    `test preload: getArchonHome() resolves to ${getArchonHome()}, not the scratch home ${testArchonHome}`
  );
}

// Bun.spawn without `env` gives a child the environment this process started with, not
// process.env as this preload changed it, so such a child would get the operator's home and
// no network guard. Default it to process.env.
for (const name of ['spawn', 'spawnSync'] as const) {
  const real = Bun[name] as (...args: unknown[]) => unknown;
  Object.assign(Bun, {
    [name]: (first: unknown, options?: { env?: unknown }): unknown =>
      Array.isArray(first)
        ? real(first, { ...options, env: options?.env ?? process.env })
        : real({ ...(first as object), env: (first as { env?: unknown }).env ?? process.env }),
  });
}

// Tests reach only loopback and local sockets unless a file calls allowNetwork(); every Bun
// child of the run, the Claude Code binary included, loads the same guard (#6995) and the same
// fsync skip from test-process-preload. Recorded refusals are raised here because code under
// test may swallow its own network errors.
process.env[NETWORK_GUARD_ENV] = 'blocked';
// `--preload=<path>`, not two words: with a space, `bun test` in a child reads `test` as a script.
process.env.BUN_OPTIONS = `--preload=${require.resolve('@archon/paths/test-process-preload')}`;
afterEach(() => {
  const refused = takeNetworkViolations();
  if (refused.length === 0) return;
  throw new Error(
    `The test tried ${String(refused.length)} network request(s) the test network guard refused:\n` +
      refused.map(target => `  - ${target}`).join('\n') +
      '\n\nStub the client, serve a fixture on 127.0.0.1, or call allowNetwork() from @archon/paths/test-utils.'
  );
});

afterAll(async () => {
  await removeTempTree(testArchonHome);
  await removeTempTree(testUserHome);
});
