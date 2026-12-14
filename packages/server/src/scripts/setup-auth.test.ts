/**
 * Runs `bun run setup-auth`, the command the Docker entrypoint runs, as a
 * subprocess in a scratch home. The subprocess is the subject: what it reads
 * from its environment, what it writes under the home, and what it prints.
 */
import { existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, test } from 'bun:test';
import { removeTempTree } from '@archon/paths/test-utils';
import { CODEX_SETUP_ENV } from '@archon/providers/codex/setup-env';

const SERVER_DIR = join(import.meta.dir, '..', '..');
const homes: string[] = [];

afterEach(async () => {
  await Promise.all(homes.splice(0).map(removeTempTree));
});

/**
 * The setup keys blanked in every child. Bun loads `.env` from the child's cwd for any key
 * the environment lacks, so an omitted key could be filled from a developer's
 * `packages/server/.env`; an empty value suppresses that.
 */
const BLANK_SETUP_KEYS = Object.fromEntries(Object.values(CODEX_SETUP_ENV).map(key => [key, '']));

/**
 * The child's whole environment is PATH, the scratch home, the blanked setup keys and
 * `env`; nothing else is inherited or loaded from `.env`.
 */
function runSetupAuth(env: Record<string, string>): { home: string; output: string } {
  const home = mkdtempSync(join(tmpdir(), 'archon-setup-auth-'));
  homes.push(home);
  const result = Bun.spawnSync([process.execPath, 'run', 'setup-auth'], {
    cwd: SERVER_DIR,
    env: {
      PATH: process.env.PATH ?? '',
      HOME: home,
      USERPROFILE: home,
      ...BLANK_SETUP_KEYS,
      ...env,
    },
  });
  expect(result.exitCode).toBe(0);
  return { home, output: result.stdout.toString() + result.stderr.toString() };
}

test('the ARCHON_CODEX_* values land in auth.json, and none is printed', () => {
  const values = {
    ARCHON_CODEX_ID_TOKEN: 'id-secret-1',
    ARCHON_CODEX_ACCESS_TOKEN: 'access-secret-2',
    ARCHON_CODEX_REFRESH_TOKEN: 'refresh-secret-3',
    ARCHON_CODEX_ACCOUNT_ID: 'account-secret-4',
  };
  const { home, output } = runSetupAuth(values);
  const auth = JSON.parse(readFileSync(join(home, '.codex', 'auth.json'), 'utf-8'));
  expect(auth.tokens).toEqual({
    id_token: 'id-secret-1',
    access_token: 'access-secret-2',
    refresh_token: 'refresh-secret-3',
    account_id: 'account-secret-4',
  });
  for (const value of Object.values(values)) expect(output).not.toContain(value);
});

test('the old unprefixed names write no auth.json', () => {
  const { home } = runSetupAuth({
    CODEX_ID_TOKEN: 'id',
    CODEX_ACCESS_TOKEN: 'access',
    CODEX_REFRESH_TOKEN: 'rt',
    CODEX_ACCOUNT_ID: 'acct',
  });
  expect(existsSync(join(home, '.codex', 'auth.json'))).toBe(false);
});
