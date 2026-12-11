// @archon-test-isolated
/** The operator operations over HTTP, read back from the status and body as a client would. */
import { describe, expect, test } from 'bun:test';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { toBranchName } from '@archon/git';
import {
  runOperatorConformance,
  type ConformanceHost,
  type OperationSurface,
} from '@archon/core/operations/operation.conformance';
import {
  operatorOperations,
  type OperatorDeps,
  type OperatorOperationName,
} from '@archon/core/operations/operator-operations';
import { webAuthHeaderName } from '../auth/config';
import { httpSurface, operatorApp } from '../test-support/operation-surface';

/** The status of each refusal, as the API reference publishes it. */
const REFUSAL_STATUS = {
  unknown_ref: 404,
  not_permitted: 403,
  run_deleted: 409,
  item_closed: 409,
  item_moved: 409,
  takes_no_answer: 409,
  not_withdrawable: 409,
  already_answered: 409,
  answer_invalid: 400,
  input_invalid: 400,
  store_not_copyable: 409,
  store_absent: 409,
  copy_failed: 409,
  destination_inside_home: 400,
  destination_missing: 404,
  config_refused: 409,
};

let operatorDeps: OperatorDeps | undefined;

/**
 * The operations as the web user `name`, identified by the trusted-proxy header, with the
 * role `role` on their user record: the caller the CLI can never be.
 */
async function asUser(
  name: string,
  role: 'member' | 'admin'
): Promise<OperationSurface<OperatorOperationName>> {
  const { findOrCreateUserByPlatformIdentity, setUserRole } = await import('@archon/core/db/users');
  const user = await findOrCreateUserByPlatformIdentity('web', name, name);
  await setUserRole(user.id, role);
  if (operatorDeps === undefined) throw new Error('The conformance install is not open yet.');
  return httpSurface(operatorOperations, operatorApp(operatorDeps), REFUSAL_STATUS, {
    [webAuthHeaderName()]: name,
  });
}

/**
 * Who may list and clean up worktrees, over HTTP. Each case owns its project and a worktree
 * record whose directory is missing: a sweep that runs retires or releases it, so a record
 * still active after a refusal shows nothing was removed.
 */
function isolationCallers(host: ConformanceHost): void {
  describe('who may list and clean up worktrees', () => {
    async function projectWithRecord(name: string, checkout: 'present' | 'gone') {
      const { createCodebase } = await import('@archon/core/db/codebases');
      const { create } = await import('@archon/core/db/isolation-environments');
      const path = join(host.home, 'callers', name);
      if (checkout === 'present') await mkdir(path, { recursive: true });
      const codebaseId = (await createCodebase({ name, default_cwd: path })).id;
      const env = await create({
        codebase_id: codebaseId,
        workflow_type: 'task',
        workflow_id: name,
        working_path: join(host.home, 'callers-worktrees', name),
        branch_name: toBranchName(name),
        created_by_platform: 'cli',
      });
      return { codebaseId, envId: env.id };
    }

    async function statusOf(envId: string) {
      const { getById } = await import('@archon/core/db/isolation-environments');
      return (await getById(envId))?.status;
    }

    test('a member lists worktrees', async () => {
      const { codebaseId, envId } = await projectWithRecord('callers-listed', 'present');
      const member = await asUser('member-lists', 'member');
      const listed = await member.call('environments', {});
      if (!listed.ok) throw new Error(`refused: ${listed.refusal.code}`);
      const { projects } = listed.result as {
        projects: { codebaseId: string; environments: { id: string }[] }[];
      };
      expect(projects.find(project => project.codebaseId === codebaseId)?.environments).toEqual([
        expect.objectContaining({ id: envId }),
      ]);
    });

    test('cleanupStale refuses a member and removes nothing; an admin sweeps', async () => {
      // The checkout is there and the worktree is not: the sweep retires the record.
      const { envId } = await projectWithRecord('callers-stale', 'present');
      const member = await asUser('member-stale', 'member');
      expect(await member.call('cleanupStale', { days: 1000 })).toMatchObject({
        ok: false,
        refusal: { code: 'not_permitted' },
      });
      expect(await statusOf(envId)).toBe('active');

      const admin = await asUser('admin-stale', 'admin');
      expect(await admin.call('cleanupStale', { days: 1000 })).toMatchObject({ ok: true });
      expect(await statusOf(envId)).toBe('destroyed');
    });

    test('cleanupMerged refuses a member and removes nothing; an admin sweeps', async () => {
      // The checkout is gone: only a sweep run with releaseGone releases the record.
      const { envId } = await projectWithRecord('callers-merged', 'gone');
      const member = await asUser('member-merged', 'member');
      expect(await member.call('cleanupMerged', { releaseGone: true })).toMatchObject({
        ok: false,
        refusal: { code: 'not_permitted' },
      });
      expect(await statusOf(envId)).toBe('active');

      const admin = await asUser('admin-merged', 'admin');
      expect(await admin.call('cleanupMerged', { releaseGone: true })).toMatchObject({
        ok: true,
      });
      expect(await statusOf(envId)).toBe('destroyed');
    });
  });
}

// Through the server's own registrar, so an entry it leaves out fails here.
runOperatorConformance(
  'HTTP',
  ({ deps }) => {
    operatorDeps = deps;
    return httpSurface(operatorOperations, operatorApp(deps), REFUSAL_STATUS);
  },
  [isolationCallers]
);
