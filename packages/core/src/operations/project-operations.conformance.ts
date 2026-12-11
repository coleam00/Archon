/**
 * The project operations' conformance fixtures: every surface (core called directly, the
 * CLI, HTTP) runs them through its own transport, from `runOperatorConformance`, and must
 * return the same result, or the same refusal, for the same input.
 */
import { describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdtemp } from 'node:fs/promises';
import { join } from 'node:path';
import type { Codebase } from '../schemas/codebase';
import type { UserRole } from '../schemas/user';
import { PROJECT_REMOVAL_REFUSAL_CASES } from '../test/project-removal-refusals';
import type { ConformanceHost, SurfaceOutcome } from './operation.conformance';
import type { ProjectRefusal } from './project-operations';

/** The project operations' fixtures, over the install `host` opens. */
export function projectConformance(host: ConformanceHost): void {
  describe('project operations', () => {
    const { call } = host;

    let projects = 0;
    /** A registered project over a fresh directory: a Git checkout with no remote, or a folder. */
    async function registered(kind: Codebase['kind']): Promise<Codebase> {
      projects += 1;
      const path = await mkdtemp(join(host.home, `project-${String(projects)}-`));
      if (kind === 'repo') execFileSync('git', ['init', '-q', path]);
      const { createCodebase } = await import('../db/codebases');
      return createCodebase({ name: `project-${String(projects)}`, default_cwd: path, kind });
    }

    // The message is prose for whoever reads it, so only its presence is compared.
    const refused = (code: ProjectRefusal['code'], fields: object = {}): SurfaceOutcome => ({
      ok: false,
      refusal: { code, message: expect.any(String), ...fields } as ProjectRefusal,
    });

    test('a base branch is pinned by name and cleared by ID, where no remote can refuse it', async () => {
      const project = await registered('repo');
      const named = { id: project.id, name: project.name };
      expect(await call('setBaseBranch', { project: project.name, baseBranch: 'release' })).toEqual(
        { ok: true, result: { project: named, baseBranch: 'release' } }
      );
      expect(await call('setBaseBranch', { project: project.id, clearBaseBranch: true })).toEqual({
        ok: true,
        result: { project: named, baseBranch: null },
      });
    });

    test('a folder project and an invalid branch name are refused, and nothing is written', async () => {
      const folder = await registered('folder');
      expect(await call('setBaseBranch', { project: folder.id, baseBranch: 'main' })).toEqual(
        refused('base_branch_invalid')
      );
      const repo = await registered('repo');
      expect(await call('setBaseBranch', { project: repo.id, baseBranch: 'bad..name' })).toEqual(
        refused('base_branch_invalid')
      );
      const { getCodebase } = await import('../db/codebases');
      expect((await getCodebase(repo.id))?.default_branch).toBe(repo.default_branch);
    });

    test('a base branch and its clearing together, or neither, are input_invalid', async () => {
      const project = await registered('repo');
      for (const input of [
        { project: project.id, baseBranch: 'release', clearBaseBranch: true },
        { project: project.id },
      ])
        expect(await call('setBaseBranch', input)).toEqual(refused('input_invalid'));
    });

    test('a project nothing is registered as is unknown to both operations', async () => {
      expect(await call('setBaseBranch', { project: 'nowhere', baseBranch: 'main' })).toEqual(
        refused('unknown_project')
      );
      expect(await call('removeProject', { project: 'nowhere' })).toEqual(
        refused('unknown_project')
      );
    });

    test('a name several projects share is refused with each of them to pick by ID', async () => {
      const [first, second] = [await registered('repo'), await registered('repo')];
      // Registration allocates unique names; an older install may still hold a shared one.
      const projectsDeps = host.deps.projects;
      const codebases = projectsDeps.codebases;
      projectsDeps.codebases = {
        ...codebases,
        listCodebaseClaims: async () =>
          (await codebases.listCodebaseClaims()).map(claim =>
            claim.id === second.id ? { ...claim, name: first.name } : claim
          ),
      };
      try {
        const candidates = expect.arrayContaining([
          { id: first.id, name: first.name },
          { id: second.id, name: first.name },
        ]);
        expect(await call('removeProject', { project: first.name })).toEqual(
          refused('ambiguous_project', { candidates })
        );
      } finally {
        projectsDeps.codebases = codebases;
      }
    });

    for (const [kind, error] of Object.entries(PROJECT_REMOVAL_REFUSAL_CASES))
      test(`removal refused as ${kind} reaches the operator by its code, and the project is kept`, async () => {
        const project = await registered('repo');
        const projectsDeps = host.deps.projects;
        const remove = projectsDeps.deleteProject;
        projectsDeps.deleteProject = async () => {
          throw error();
        };
        try {
          expect(await call('removeProject', { project: project.id })).toEqual(
            refused(kind as ProjectRefusal['code'])
          );
        } finally {
          projectsDeps.deleteProject = remove;
        }
        const { getCodebase } = await import('../db/codebases');
        expect(await getCodebase(project.id)).not.toBeNull();
      });

    let users = 0;
    /** A signed-in user with `role`, named by the `web` identity a surface signs it in by. */
    async function signedIn(role: UserRole): Promise<string> {
      users += 1;
      const identity = `${role}-${String(users)}`;
      const user = await host.users.findOrCreateUserByPlatformIdentity('web', identity);
      if (user === null) throw new Error('the user was not created');
      const { setUserRole } = await import('../db/users');
      await setUserRole(user.id, role);
      return identity;
    }
    // The CLI acts only as the operator, whom every other fixture here calls as.
    if (host.signsIn)
      test('a member is refused both operations before any project is read; an admin is not', async () => {
        const project = await registered('repo');
        const member = await signedIn('member');
        const projectsDeps = host.deps.projects;
        const codebases = projectsDeps.codebases;
        const unread = async (): Promise<never> => {
          throw new Error('a refused caller read the project store');
        };
        projectsDeps.codebases = {
          listCodebaseClaims: unread,
          getCodebase: unread,
          updateCodebase: unread,
        };
        try {
          expect(
            await host.callAs(member, 'setBaseBranch', {
              project: project.id,
              baseBranch: 'release',
            })
          ).toEqual(refused('not_permitted'));
          expect(await host.callAs(member, 'removeProject', { project: project.id })).toEqual(
            refused('not_permitted')
          );
        } finally {
          projectsDeps.codebases = codebases;
        }
        const { getCodebase } = await import('../db/codebases');
        expect(await getCodebase(project.id)).toMatchObject({
          default_branch: project.default_branch,
        });

        const admin = await signedIn('admin');
        const named = { id: project.id, name: project.name };
        expect(
          await host.callAs(admin, 'setBaseBranch', { project: project.id, baseBranch: 'release' })
        ).toEqual({ ok: true, result: { project: named, baseBranch: 'release' } });
        expect(await host.callAs(admin, 'removeProject', { project: project.id })).toEqual({
          ok: true,
          result: { removed: named },
        });
      });

    test('a project is removed and named, and is then unknown', async () => {
      const project = await registered('repo');
      expect(await call('removeProject', { project: project.id, force: true })).toEqual({
        ok: true,
        result: { removed: { id: project.id, name: project.name } },
      });
      expect(await call('removeProject', { project: project.id })).toEqual(
        refused('unknown_project')
      );
    });
  });
}
