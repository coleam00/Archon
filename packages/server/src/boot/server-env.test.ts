// @archon-test-isolated
import { afterEach, beforeEach, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { GITHUB_APP_KEYS } from '@archon/paths/github-token-env';
import { trackTempRoots } from '@archon/paths/test-utils';
import { loadServerEnv } from './server-env';

const trackTempRoot = trackTempRoots();
const TOUCHED = ['ARCHON_HOME', 'TEST_SERVER_ENV_DEV', ...GITHUB_APP_KEYS];
let saved: Record<string, string | undefined>;

beforeEach(() => {
  saved = Object.fromEntries(TOUCHED.map(key => [key, process.env[key]]));
  for (const key of TOUCHED) delete process.env[key];
});

afterEach(() => {
  for (const key of TOUCHED) {
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  }
});

test('a source checkout fills development settings but not the server GitHub App', () => {
  const root = trackTempRoot(mkdtempSync(join(tmpdir(), 'archon-server-env-')));
  const home = join(root, 'home');
  const checkout = join(root, 'checkout');
  const cwd = join(root, 'cwd');
  for (const dir of [home, checkout, cwd]) mkdirSync(dir);
  writeFileSync(join(checkout, '.env'), 'TEST_SERVER_ENV_DEV=1\nGITHUB_APP_ID=4321\n');
  process.env.ARCHON_HOME = home;

  loadServerEnv(checkout, cwd);

  expect(process.env.TEST_SERVER_ENV_DEV).toBe('1');
  expect(process.env.GITHUB_APP_ID).toBeUndefined();
});
