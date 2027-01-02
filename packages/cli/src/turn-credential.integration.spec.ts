// @archon-test-isolated
/**
 * A chat member's assistant runs `archon` with its turn's credential, and the CLI acts as that
 * member: the operator table refuses what it refuses the member on HTTP, every command off the
 * table except reads of runs and the docs is refused, and a credential that is gone is refused
 * rather than read as the operator. Runs `runCli` in process over a scratch SQLite home.
 */
import { afterEach, beforeEach, expect, test } from 'bun:test';
import { mkdtemp } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { removeTempTree } from '@archon/paths/test-utils';
import { closeDatabase, pool, resetDatabase } from '@archon/core/db/connection';
import { findOrCreateUserByPlatformIdentity, setUserRole } from '@archon/core/db/users';
import { mintTurnCredential, revokeTurnCredential } from '@archon/core/db/operator-tokens';
import { createWorkflowStore } from '@archon/core/workflows/store-adapter';
import { captureCli } from './test-support/command';

const saved = { home: process.env.ARCHON_HOME, database: process.env.DATABASE_URL };
let root = '';
let otherUsersRun = '';
let credential = { id: '', token: '' };

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'archon-turn-credential-'));
  process.env.ARCHON_HOME = join(root, 'home');
  delete process.env.DATABASE_URL;
  resetDatabase();
  const member = await findOrCreateUserByPlatformIdentity('slack', 'U-MEMBER', 'member');
  const other = await findOrCreateUserByPlatformIdentity('slack', 'U-OTHER', 'other');
  await setUserRole(member.id, 'member');
  await setUserRole(other.id, 'member');
  const run = await createWorkflowStore().createWorkflowRun({
    workflow_name: 'others-work',
    user_message: '',
  });
  await pool.query('UPDATE remote_agent_workflow_runs SET user_id = $1 WHERE id = $2', [
    other.id,
    run.id,
  ]);
  otherUsersRun = run.id;
  credential = await mintTurnCredential(member.id);
  await closeDatabase();
});

afterEach(async () => {
  await closeDatabase();
  if (saved.home === undefined) delete process.env.ARCHON_HOME;
  else process.env.ARCHON_HOME = saved.home;
  if (saved.database === undefined) delete process.env.DATABASE_URL;
  else process.env.DATABASE_URL = saved.database;
  await removeTempTree(root);
});

const asMember = (argv: string[]) =>
  captureCli([...argv, '--cwd', root], { ARCHON_TURN_CREDENTIAL: credential.token });

test("the table refuses a member's shell every scope and another user's run", async () => {
  const reset = await asMember([
    'workflow',
    'reset-sessions',
    '--workflow',
    'others-work',
    '--all-scopes',
    '--json',
  ]);
  expect(reset.status).toBe(2);
  expect(JSON.parse(reset.stdout)).toMatchObject({ ok: false, refusal: { code: 'not_permitted' } });

  const cancel = await asMember(['workflow', 'cancel', '--run', otherUsersRun, '--json']);
  expect(cancel.status).toBe(2);
  expect(JSON.parse(cancel.stdout)).toMatchObject({
    ok: false,
    refusal: { code: 'not_permitted' },
  });
});

test("a member's shell reads runs, and every other command off the table is refused", async () => {
  const read = await asMember(['workflow', 'get', otherUsersRun, '--json']);
  expect(read.status).toBe(0);
  expect(JSON.parse(read.stdout)).toMatchObject({ id: otherUsersRun });
  // `workflow items` reads one registered project.
  expect(await captureCli(['project', 'add', '--path', root, '--folder'])).toMatchObject({
    status: 0,
  });
  for (const argv of [['docs'], ['workflow', 'items', '--json']])
    expect(await asMember(argv)).toMatchObject({ status: 0 });
  // The command itself answers: this run is in no project.
  const result = await asMember([
    'workflow',
    'result',
    otherUsersRun,
    '--project-of',
    otherUsersRun,
    '--json',
  ]);
  expect(JSON.parse(result.stdout)).toMatchObject({ refusal: { code: 'no_project' } });

  // `forge` routes before the project gate; `--internal-resume-run` names the `runStart`
  // command but runs a resume's owner, which continues any run unchecked.
  const asJson = await asMember(['metrics', '--json']);
  expect(asJson.status).toBe(2);
  expect(JSON.parse(asJson.stdout)).toEqual({
    ok: false,
    refusal: { code: 'not_permitted', message: expect.stringMatching(/^'metrics' is not/) },
  });
  for (const argv of [
    ['user', 'role', 'someone', 'admin'],
    ['forge', 'pr.view'],
    ['workflow', 'run', '--internal-resume-run', otherUsersRun],
  ]) {
    const refused = await asMember(argv);
    expect(refused.status).toBe(2);
    expect(refused.stderr).toMatch(/^Error: '.*' is not available under a chat turn/);
  }
});

test('a revoked turn credential is refused, never read as the operator', async () => {
  await revokeTurnCredential(credential.id);
  await closeDatabase();
  const after = await asMember(['workflow', 'get', otherUsersRun, '--json']);
  expect(after.status).toBe(1);
  expect(JSON.parse(after.stdout)).toMatchObject({
    ok: false,
    error: expect.stringContaining('credential (ARCHON_TURN_CREDENTIAL) is no longer valid'),
  });
});

test('without a turn credential the CLI acts as the operator', async () => {
  const reset = await captureCli([
    'workflow',
    'reset-sessions',
    '--workflow',
    'others-work',
    '--all-scopes',
    '--json',
    '--cwd',
    root,
  ]);
  expect(reset.status).toBe(0);
  expect(JSON.parse(reset.stdout)).toMatchObject({ ok: true, scope: null });
});
