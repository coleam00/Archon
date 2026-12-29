import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { getArchonHome, getRepoArchonEnvPath } from '@archon/paths/archon-paths';
import { loadUserEnv } from '@archon/paths/env-loader';
import { removeTempTree } from '@archon/paths/test-utils';
import type { ARCHON_HOME_INPUT_KEYS } from '../packages/paths/src/home-input-keys';

/**
 * Keeps the processes this repository's checks and tests start off the Archon home and database
 * of whoever runs them. Opening a database applies this checkout's schema to it, so a check that
 * reached the operator's home would migrate their live install.
 */

/** Carries the operator's real Archon home to children whose ARCHON_HOME is a scratch one. */
export const OPERATOR_HOME_ENV = 'ARCHON_TEST_OPERATOR_HOME';

/** The operator's real Archon home, also in a process that already runs on a scratch one. */
export function operatorArchonHome(env: NodeJS.ProcessEnv = process.env): string {
  // getArchonHome, not ARCHON_HOME alone: in an agent node's shell ARCHON_HOME is blank and
  // ARCHON_INSTALL_HOME carries the install's home.
  return env[OPERATOR_HOME_ENV] || getArchonHome(env);
}

/**
 * HOME and USERPROFILE stay as they are: Bun keeps its caches there, and the test removal guard
 * has to know the real one.
 */
type ScratchHomeKey = Exclude<(typeof ARCHON_HOME_INPUT_KEYS)[number], 'HOME' | 'USERPROFILE'>;

/**
 * The values that, laid over `env`, make `home` the Archon home and leave no database URL.
 * '' rather than a missing key: a Bun child's `.env` loading restores a missing one.
 */
export function scratchArchonEnv(
  home: string,
  env: NodeJS.ProcessEnv = process.env
): Record<string, string> {
  const homeKeys: Record<ScratchHomeKey, string> = {
    ARCHON_HOME: home,
    ARCHON_INSTALL_HOME: '',
    // Docker detection overrides ARCHON_HOME, which inside the Archon container would be the
    // container's real /.archon.
    ARCHON_DOCKER: '',
    WORKSPACE_PATH: '',
  };
  return {
    ...homeKeys,
    DATABASE_URL: '',
    // Every new home would otherwise report itself as a new install.
    ARCHON_TELEMETRY_DISABLED: env.ARCHON_TELEMETRY_DISABLED ?? '1',
    [OPERATOR_HOME_ENV]: operatorArchonHome(env),
  };
}

/**
 * The root `cli` script runs in packages/cli, and the CLI applies `<cwd>/.archon/.env` over the
 * environment it is given, so a DATABASE_URL in that file would win over the blank one.
 */
export function refuseCliDatabaseFile(
  cliDirectory = join(import.meta.dir, '..', 'packages', 'cli')
): void {
  const path = getRepoArchonEnvPath(cliDirectory);
  const fromFile: NodeJS.ProcessEnv = {};
  loadUserEnv(path, fromFile);
  if (!fromFile.DATABASE_URL) return;
  throw new Error(
    `${path} sets DATABASE_URL, which the CLI applies over the blank one the checks give it, so ` +
      'they would open that database. Move the key to the .env of your Archon home.'
  );
}

/** Runs `run` with the environment of a new scratch Archon home, and removes the home after it. */
export async function withScratchArchonHome<T>(
  run: (env: NodeJS.ProcessEnv) => Promise<T>
): Promise<T> {
  refuseCliDatabaseFile();
  const home = mkdtempSync(join(tmpdir(), 'archon-check-home-'));
  try {
    return await run({ ...process.env, ...scratchArchonEnv(home) });
  } finally {
    await removeTempTree(home);
  }
}
