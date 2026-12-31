import { expect } from 'bun:test';
import { resolve } from 'node:path';
import { toBranchName } from '@archon/git';
import { registerBuiltinProviders, registerCommunityProviders } from '@archon/providers/in-process';
import { moveProjectRemedy } from '../utils/codebase-path';
import { setPlatformPolicies } from '../platforms/registry';
import type { IDatabase } from '../db/adapters/types';

export async function verifyCodebasePathContract(db: IDatabase): Promise<void> {
  setPlatformPolicies([{ id: 'cli', workspaceRetention: 'age-based' }]);
  // Registration loads configuration, so the contract registers providers as a host does.
  registerBuiltinProviders();
  registerCommunityProviders();
  const codebases = await import('../db/codebases');
  const environments = await import('../db/isolation-environments');
  const absolutePath = resolve('project-path-contract');
  const relativePaths = ['projects/repo', '', './repo', '~/repo'];
  for (const default_cwd of relativePaths) {
    await expect(codebases.createCodebase({ name: 'invalid', default_cwd })).rejects.toBeInstanceOf(
      codebases.InvalidCodebaseDefaultCwdError
    );
  }
  expect(await codebases.listCodebaseRegistrations()).toEqual([]);
  const project = await codebases.createCodebase({
    name: 'Client "Ops"',
    default_cwd: absolutePath,
    kind: 'folder',
    repository_url: 'https://example.test/repo',
    default_branch: 'main',
  });
  const env = await environments.create({
    codebase_id: project.id,
    workflow_type: 'task',
    workflow_id: 'path-contract',
    working_path: absolutePath,
    branch_name: toBranchName('path-contract'),
    created_by_platform: 'cli',
    metadata: { key: 'value' },
  });
  expect(env.metadata).toMatchObject({ key: 'value' });
  await db.query('UPDATE remote_agent_isolation_environments SET created_at = $1 WHERE id = $2', [
    '2000-01-01 00:00:00',
    env.id,
  ]);
  for (const default_cwd of relativePaths) {
    const refused = codebases.updateCodebase(project, { default_cwd });
    await expect(refused).rejects.toBeInstanceOf(codebases.InvalidCodebaseDefaultCwdError);
    await expect(refused).rejects.toThrow(moveProjectRemedy(project.name));
  }
  expect((await codebases.getCodebase(project.id))?.default_cwd).toBe(absolutePath);
  await db.query(
    'UPDATE remote_agent_codebases SET default_cwd = $1, storage_key = NULL WHERE id = $2',
    ['projects/repo', project.id]
  );
  for (const read of [
    () => codebases.getCodebase(project.id),
    () => codebases.findCodebaseByDefaultCwd('projects/repo'),
    () => environments.findActiveByBranchName(project.id, 'path-contract'),
  ]) {
    await expect(read()).rejects.toBeInstanceOf(codebases.InvalidCodebaseDefaultCwdError);
  }
  // A read over every project returns the row as stored; whoever uses the checkout checks it.
  expect(await environments.listAllActiveWithCodebase()).toMatchObject([
    { id: env.id, codebase_name: project.name, codebase_default_cwd: 'projects/repo' },
  ]);
  expect((await environments.findStaleEnvironments(7)).map(row => row.id)).toEqual([env.id]);
  expect(await codebases.findCodebaseByPathPrefix(absolutePath)).toBeNull();
  expect(await codebases.listCodebaseClaims()).toMatchObject([
    { id: project.id, default_cwd: 'projects/repo' },
  ]);
  expect(await codebases.listCodebaseRegistrations()).toEqual([
    {
      id: project.id,
      name: project.name,
      kind: project.kind,
      stored_default_cwd: 'projects/repo',
    },
  ]);
  const stored = await db.query<{ default_cwd: string }>(
    'SELECT default_cwd FROM remote_agent_codebases WHERE id = $1',
    [project.id]
  );
  expect(stored.rows[0]?.default_cwd).toBe('projects/repo');
  await codebases.moveCodebase(project.id, absolutePath);
  expect(await codebases.getCodebase(project.id)).toMatchObject({
    id: project.id,
    name: project.name,
    kind: 'folder',
    default_cwd: absolutePath,
    repository_url: project.repository_url,
    default_branch: project.default_branch,
  });
  expect((await environments.findStaleEnvironments(7)).map(row => row.id)).toEqual([env.id]);
  expect(
    (await environments.findActiveByBranchName(project.id, 'path-contract'))?.metadata
  ).toEqual(env.metadata);
  expect((await environments.listAllActiveWithCodebase())[0]?.codebase_default_cwd).toBe(
    absolutePath
  );
  // One row per checkout: a second registration at the same default_cwd, under a free name,
  // is refused under the store's lock (a racing registration then returns the first row).
  await expect(
    codebases.createCodebase({ name: 'second', default_cwd: absolutePath, kind: 'folder' })
  ).rejects.toThrow(
    `The checkout ${absolutePath} is already registered as project "${project.name}".`
  );
  expect((await codebases.listCodebaseClaims()).map(row => row.id)).toEqual([project.id]);
}
