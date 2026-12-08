import { existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, spyOn, test } from 'bun:test';
import { removeTempTree } from '@archon/paths/test-utils';
import { setupAuth } from './setup-auth';

const homes: string[] = [];

afterEach(async () => {
  await Promise.all(homes.splice(0).map(removeTempTree));
});

/** Run setupAuth in a scratch home and capture everything it prints. */
function run(env: Record<string, string>): { home: string; output: string } {
  const home = mkdtempSync(join(tmpdir(), 'archon-setup-auth-'));
  homes.push(home);
  const spies = [spyOn(console, 'log'), spyOn(console, 'warn'), spyOn(console, 'error')];
  for (const spy of spies) spy.mockImplementation(() => undefined);
  try {
    setupAuth(env, home);
    return { home, output: JSON.stringify(spies.map(spy => spy.mock.calls)) };
  } finally {
    for (const spy of spies) spy.mockRestore();
  }
}

test('the ARCHON_CODEX_* values land in auth.json, and none is printed', () => {
  const values = {
    ARCHON_CODEX_ID_TOKEN: 'id-secret-1',
    ARCHON_CODEX_ACCESS_TOKEN: 'access-secret-2',
    ARCHON_CODEX_REFRESH_TOKEN: 'refresh-secret-3',
    ARCHON_CODEX_ACCOUNT_ID: 'account-secret-4',
  };
  const { home, output } = run(values);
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
  const { home } = run({
    CODEX_ID_TOKEN: 'id',
    CODEX_ACCESS_TOKEN: 'access',
    CODEX_REFRESH_TOKEN: 'rt',
    CODEX_ACCOUNT_ID: 'acct',
  });
  expect(existsSync(join(home, '.codex', 'auth.json'))).toBe(false);
});
