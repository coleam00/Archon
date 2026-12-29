import { describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { getArchonHome } from '@archon/paths/archon-paths';
import { installedTestHomeGuard } from '@archon/paths/test-home-guard';
import { trackTempRoots } from '@archon/paths/test-utils';
import {
  OPERATOR_HOME_ENV,
  operatorArchonHome,
  refuseCliDatabaseFile,
  scratchArchonEnv,
  withScratchArchonHome,
} from './scratch-home';

const track = trackTempRoots();

describe('scratchArchonEnv', () => {
  const operatorHome = resolve('/operator/archon');
  const scratch = resolve('/scratch/one');

  test('no inherited value moves the home or names a database', () => {
    const inherited = {
      ARCHON_HOME: operatorHome,
      ARCHON_INSTALL_HOME: operatorHome,
      ARCHON_DOCKER: 'true',
      WORKSPACE_PATH: '/workspace',
      DATABASE_URL: 'postgresql://operator@db/archon',
    };
    const env = { ...inherited, ...scratchArchonEnv(scratch, inherited) };
    expect(getArchonHome(env)).toBe(scratch);
    expect(env.DATABASE_URL).toBe('');
  });

  test("a second scratch home still knows the operator's", () => {
    const first = scratchArchonEnv(scratch, { ARCHON_HOME: operatorHome });
    const second = scratchArchonEnv(resolve('/scratch/two'), first);
    expect(operatorArchonHome(second)).toBe(operatorHome);
  });
});

describe('withScratchArchonHome', () => {
  test('removes the home after a return and after a throw', async () => {
    const homes: string[] = [];
    const use = (env: NodeJS.ProcessEnv): void => {
      const home = getArchonHome(env);
      expect(existsSync(home)).toBe(true);
      writeFileSync(join(home, 'archon.db'), '');
      homes.push(home);
    };
    await withScratchArchonHome(async env => use(env));
    await expect(
      withScratchArchonHome(async env => {
        use(env);
        throw new Error('check failed');
      })
    ).rejects.toThrow('check failed');
    expect(homes).toHaveLength(2);
    expect(homes.filter(home => existsSync(home))).toEqual([]);
  });
});

test("refuses a DATABASE_URL in the CLI directory's .archon/.env, naming the file", () => {
  const directory = track(mkdtempSync(join(tmpdir(), 'scratch-home-cli-')));
  expect(() => refuseCliDatabaseFile(directory)).not.toThrow();
  const file = join(directory, '.archon', '.env');
  mkdirSync(join(directory, '.archon'));
  writeFileSync(file, 'DATABASE_URL=postgresql://operator@db/archon\n');
  expect(() => refuseCliDatabaseFile(directory)).toThrow(file);
});

// Fails under a runner that supplies a scratch home (`bun run validate --only script-tests`) when
// the preload takes that home for the operator's.
test("the removal guard protects the operator's home, not a runner's scratch one", () => {
  expect(installedTestHomeGuard()?.protectedRoots).toContain(process.env[OPERATOR_HOME_ENV]);
});
