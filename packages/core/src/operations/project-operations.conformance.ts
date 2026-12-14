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
import { PROJECT_REMOVAL_REFUSAL_CASES } from '../test/project-removal-refusals';
import type { ConformanceHost, SurfaceOutcome } from './operation.conformance';
import { projectRefusals, type ProjectRefusal } from './project-operations';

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
          refused('project_ambiguous', { candidates })
        );
      } finally {
        projectsDeps.codebases = codebases;
      }
    });

    // A `conflict` refusal is found before anything is removed, so the registration stays; a
    // `failed` one comes after removal started, so only its code is compared.
    for (const [kind, error] of Object.entries(PROJECT_REMOVAL_REFUSAL_CASES)) {
      const keepsProject = projectRefusals.kinds[kind as ProjectRefusal['code']] === 'conflict';
      test(`removal refused as ${kind} reaches the operator by its code${keepsProject ? ', and the project is kept' : ''}`, async () => {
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
        if (!keepsProject) return;
        const { getCodebase } = await import('../db/codebases');
        expect(await getCodebase(project.id)).not.toBeNull();
      });
    }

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
