/**
 * The project operations' conformance fixtures: every surface (core called directly, the
 * CLI, HTTP) runs them through its own transport, from `runOperatorConformance`, and must
 * return the same result, or the same refusal, for the same input.
 */
import { describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, realpathSync, symlinkSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { storageKeyToRecord } from '@archon/paths/archon-paths';
import type { Codebase } from '../schemas/codebase';
import { PROJECT_REMOVAL_REFUSAL_CASES } from '../test/project-removal-refusals';
import type { ConformanceHost, SurfaceOutcome } from './operation.conformance';
import {
  projectOperationEntries,
  projectRefusals,
  type ProjectRefusal,
} from './project-operations';

/** The project operations' fixtures, over the install `host` opens. */
export function projectConformance(host: ConformanceHost): void {
  describe('project operations', () => {
    const { call } = host;

    let projects = 0;
    /**
     * A registered project over a fresh directory: a folder, or a Git checkout with no remote
     * whose one local branch is `main`.
     */
    async function registered(kind: Codebase['kind']): Promise<Codebase> {
      projects += 1;
      const path = await mkdtemp(join(host.home, `project-${String(projects)}-`));
      if (kind === 'repo') {
        const git = (...args: string[]) => execFileSync('git', ['-C', path, ...args]);
        git('init', '-qb', 'main');
        git(
          '-c',
          'user.name=T',
          '-c',
          'user.email=t@example.test',
          'commit',
          '-q',
          '--allow-empty',
          '-m',
          'init'
        );
      }
      const { createCodebase } = await import('../db/codebases');
      return createCodebase({ name: `project-${String(projects)}`, default_cwd: path, kind });
    }

    // The message is prose for whoever reads it, so only its presence is compared.
    const refused = (code: ProjectRefusal['code'], fields: object = {}): SurfaceOutcome => ({
      ok: false,
      refusal: { code, message: expect.any(String), ...fields } as ProjectRefusal,
    });

    test('with no remote, a local base branch is pinned by name and cleared by ID, and a missing one is refused', async () => {
      const project = await registered('repo');
      const named = { id: project.id, name: project.name };
      expect(await call('projectSet', { project: project.name, baseBranch: 'release' })).toEqual(
        refused('base_branch_not_found')
      );
      const { getCodebase } = await import('../db/codebases');
      expect((await getCodebase(project.id))?.default_branch).toBe(project.default_branch);
      expect(await call('projectSet', { project: project.name, baseBranch: 'main' })).toEqual({
        ok: true,
        result: { project: named, baseBranch: 'main' },
      });
      expect(await call('projectSet', { project: project.id, clearBaseBranch: true })).toEqual({
        ok: true,
        result: { project: named, baseBranch: null },
      });
    });

    test('a folder project and an invalid branch name are refused, and nothing is written', async () => {
      const folder = await registered('folder');
      expect(await call('projectSet', { project: folder.id, baseBranch: 'main' })).toEqual(
        refused('base_branch_invalid')
      );
      const repo = await registered('repo');
      expect(await call('projectSet', { project: repo.id, baseBranch: 'bad..name' })).toEqual(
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
        expect(await call('projectSet', input)).toEqual(refused('input_invalid'));
    });

    test('every registered project is listed with its key, by the row a registration returns', async () => {
      projects += 1;
      const path = await mkdtemp(join(host.home, `listed-${String(projects)}-`));
      const added = await call('projectAdd', { path, folder: true });
      if (!added.ok) throw new Error('the registration was refused');
      const listed = await call('projectList', {});
      if (!listed.ok) throw new Error('the list was refused');
      const { projects: rows } = listed.result as { projects: { id: string; key: string }[] };
      const row = (added.result as { project: { id: string; key: string } }).project;
      expect(rows).toContainEqual(row);
      expect(row.key).toStartWith('_folder/');
    });

    // A relative path is what older versions could write; an absolute one whose directory is
    // gone is a checkout moved or deleted after registration.
    for (const [kind, label, storedAs] of [
      ['relative_path', 'a relative path', () => 'projects/repo'],
      [
        'missing_checkout',
        'a checkout that no longer exists',
        () => join(host.home, 'gone', 'checkout'),
      ],
    ] as const) {
      test(`a row stored with ${label} is listed, marked with its repair, and not rewritten`, async () => {
        const [bad, good] = [await registered('folder'), await registered('folder')];
        const stored = storedAs();
        const { getDatabase } = await import('../db/connection');
        const storedPath = async (): Promise<string | undefined> =>
          (
            await getDatabase().query<{ default_cwd: string }>(
              'SELECT default_cwd FROM remote_agent_codebases WHERE id = $1',
              [bad.id]
            )
          ).rows[0]?.default_cwd;
        type Row = { id: string; problem?: { kind: string; message: string } };
        const list = async (): Promise<Row[]> => {
          const listed = await call('projectList', {});
          if (!listed.ok) throw new Error('the list was refused');
          return (listed.result as { projects: Row[] }).projects;
        };
        await getDatabase().query(
          'UPDATE remote_agent_codebases SET default_cwd = $1 WHERE id = $2',
          [stored, bad.id]
        );
        try {
          const rows = await list();
          const problem = rows.find(row => row.id === bad.id)?.problem;
          expect(problem?.kind).toBe(kind);
          expect(problem?.message).toContain(bad.name);
          expect(problem?.message).toContain(stored);
          expect(problem?.message).toContain('archon project move');
          expect(rows.find(row => row.id === good.id)).not.toHaveProperty('problem');
          expect(await storedPath()).toBe(stored);
        } finally {
          // The move the problem names repairs the row, and later fixtures never meet it.
          expect(
            await call('projectMove', { project: bad.id, path: bad.default_cwd })
          ).toMatchObject({ ok: true });
        }
        expect(await storedPath()).toBe(bad.default_cwd);
        expect((await list()).find(row => row.id === bad.id)).not.toHaveProperty('problem');
      });
    }

    test('a second project on one remote is listed, and names the oldest, which stands for the remote', async () => {
      const { getDatabase } = await import('../db/connection');
      const [older, newer] = [await registered('repo'), await registered('repo')];
      // Registration refuses the second one; an older install may still hold both.
      for (const [{ id }, createdAt] of [
        [older, '2020-01-01 00:00:00'],
        [newer, '2020-01-02 00:00:00'],
      ] as const)
        await getDatabase().query(
          'UPDATE remote_agent_codebases SET repository_url = $1, created_at = $2 WHERE id = $3',
          ['https://git.example/acme/shared', createdAt, id]
        );
      const listed = await call('projectList', {});
      if (!listed.ok) throw new Error('the list was refused');
      const rows = projectOperationEntries.projectList.result.parse(listed.result).projects;
      expect(rows.find(row => row.id === older.id)).not.toHaveProperty('duplicateOf');
      expect(rows.find(row => row.id === newer.id)?.duplicateOf).toEqual({
        id: older.id,
        name: older.name,
      });
      // Later fixtures never meet the pair.
      for (const { id } of [newer, older])
        expect(await call('projectRemove', { project: id })).toMatchObject({ ok: true });
    });

    test('a row stored as `.` is listed without a key, and is moved or removed with its repair', async () => {
      const { getDatabase } = await import('../db/connection');
      const [moved, removed] = [await registered('repo'), await registered('repo')];
      for (const { id } of [moved, removed])
        await getDatabase().query(
          "UPDATE remote_agent_codebases SET default_cwd = '.', storage_key = NULL WHERE id = $1",
          [id]
        );
      const rowOf = async (id: string) => {
        const listed = await call('projectList', {});
        if (!listed.ok) throw new Error('the list was refused');
        return projectOperationEntries.projectList.result
          .parse(listed.result)
          .projects.find(row => row.id === id);
      };
      expect(await rowOf(moved.id)).toMatchObject({
        key: null,
        path: '.',
        problem: { kind: 'relative_path' },
      });
      expect(
        await call('projectMove', { project: moved.name, path: moved.default_cwd })
      ).toMatchObject({ ok: true, result: { previousPath: '.', moved: true } });
      const repaired = await rowOf(moved.id);
      expect(repaired).not.toHaveProperty('problem');
      expect(repaired?.key).toStartWith('_local/');
      expect(await call('projectRemove', { project: removed.name })).toEqual({
        ok: true,
        result: { removed: { id: removed.id, name: removed.name } },
      });
      expect(await rowOf(removed.id)).toBeUndefined();
    });

    test('an unknown project is refused with the operation that lists the projects', async () => {
      const outcome = await call('projectRemove', { project: 'nowhere' });
      expect(outcome).toEqual(refused('unknown_project'));
      if (outcome.ok) throw new Error('not refused');
      expect(outcome.refusal.message).toContain('projectList');
    });

    test('a project nothing is registered as is unknown to both operations', async () => {
      expect(await call('projectSet', { project: 'nowhere', baseBranch: 'main' })).toEqual(
        refused('unknown_project')
      );
      expect(await call('projectRemove', { project: 'nowhere' })).toEqual(
        refused('unknown_project')
      );
      expect(await call('projectMove', { project: 'nowhere', path: host.home })).toEqual(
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
        expect(await call('projectRemove', { project: first.name })).toEqual(
          refused('project_ambiguous', { candidates })
        );
        expect(await call('projectMove', { project: first.name, path: host.home })).toEqual(
          refused('project_ambiguous', { candidates })
        );
      } finally {
        projectsDeps.codebases = codebases;
      }
    });

    test('a renamed project is named by its key for each change to it', async () => {
      const project = await registered('repo');
      const key = storageKeyToRecord(project);
      if (key === null) throw new Error('the project has no key');
      expect(key).not.toBe(project.name);
      const renamed = { id: project.id, name: `by-key-${project.name}` };
      expect(await call('projectRename', { project: key, name: renamed.name })).toEqual({
        ok: true,
        result: { project: renamed },
      });
      expect(await call('projectSet', { project: key, baseBranch: 'main' })).toEqual({
        ok: true,
        result: { project: renamed, baseBranch: 'main' },
      });
      expect(await call('projectMove', { project: key, path: project.default_cwd })).toMatchObject({
        ok: true,
        result: { project: renamed },
      });
      expect(await call('projectRemove', { project: key })).toEqual({
        ok: true,
        result: { removed: renamed, keptCheckout: project.default_cwd },
      });
    });

    test("a text that is one project's name and another's key changes neither, and each id works", async () => {
      const [keyed, named] = [await registered('repo'), await registered('repo')];
      const text = storageKeyToRecord(keyed);
      if (text === null) throw new Error('the project has no key');
      expect(await call('projectRename', { project: named.id, name: text })).toMatchObject({
        ok: true,
      });
      const { getCodebase } = await import('../db/codebases');
      const rows = async () => [await getCodebase(keyed.id), await getCodebase(named.id)];
      const before = await rows();
      const ambiguous = refused('project_ambiguous', {
        candidates: expect.arrayContaining([
          { id: keyed.id, name: keyed.name },
          { id: named.id, name: text },
        ]),
      });
      const target = realpathSync(await mkdtemp(join(host.home, 'clash-')));
      for (const [operation, input] of [
        ['projectSet', { baseBranch: 'main' }],
        ['projectRename', { name: 'clash-renamed' }],
        ['projectMove', { path: target }],
        ['projectRemove', {}],
      ] as const)
        expect(await call(operation, { project: text, ...input })).toEqual(ambiguous);
      expect(await rows()).toEqual(before);

      for (const { id, default_cwd } of [keyed, named]) {
        expect(await call('projectSet', { project: id, baseBranch: 'main' })).toMatchObject({
          ok: true,
        });
        expect(await call('projectMove', { project: id, path: default_cwd })).toMatchObject({
          ok: true,
        });
        expect(await call('projectRename', { project: id, name: `freed-${id}` })).toMatchObject({
          ok: true,
        });
        expect(await call('projectRemove', { project: id })).toMatchObject({ ok: true });
      }
    });

    // A `conflict` refusal is found before anything is removed, so the registration stays; a
    // `failed` one comes after removal started, so only its code is compared.
    for (const [kind, error] of Object.entries(PROJECT_REMOVAL_REFUSAL_CASES)) {
      const keepsProject =
        projectRefusals.byCode[kind as ProjectRefusal['code']].kind === 'conflict';
      test(`removal refused as ${kind} reaches the operator by its code${keepsProject ? ', and the project is kept' : ''}`, async () => {
        const project = await registered('repo');
        const projectsDeps = host.deps.projects;
        const remove = projectsDeps.deleteProject;
        projectsDeps.deleteProject = async () => {
          throw error();
        };
        try {
          expect(await call('projectRemove', { project: project.id })).toEqual(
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

    test('a directory registers as a folder by path once, and a repeat changes nothing', async () => {
      projects += 1;
      const path = await mkdtemp(join(host.home, `folder-${String(projects)}-`));
      const project = {
        id: expect.any(String),
        name: expect.any(String),
        kind: 'folder',
        key: expect.any(String),
        path: expect.any(String),
        baseBranch: null,
      };
      const first = await call('projectAdd', { path, folder: true });
      expect(first).toEqual({ ok: true, result: { project, registered: true } });
      const again = await call('projectAdd', { path, folder: true });
      expect(again).toEqual({ ok: true, result: { project, registered: false } });
      // The repeat names the same project.
      if (!first.ok) throw new Error('the first registration was refused');
      expect(again).toEqual({
        ok: true,
        result: { ...(first.result as object), registered: false },
      });
    });

    test('a repeat under another name is refused with the rename; the same name or none changes nothing', async () => {
      const project = await registered('repo');
      const differentName = refused('registration_refused', {
        message: expect.stringMatching(new RegExp(`"${project.name}".*project rename`)),
      });
      const path = project.default_cwd;
      expect(await call('projectAdd', { path, name: `${project.name}-other` })).toEqual(
        differentName
      );
      // A checkout found through Git, not by its exact row, is held to the same rule.
      const subdirectory = join(path, 'sub');
      mkdirSync(subdirectory);
      expect(
        await call('projectAdd', { path: subdirectory, name: `${project.name}-other` })
      ).toEqual(differentName);
      const unchanged: SurfaceOutcome = {
        ok: true,
        result: {
          project: expect.objectContaining({ id: project.id, name: project.name }),
          registered: false,
        },
      };
      expect(await call('projectAdd', { path, name: project.name })).toEqual(unchanged);
      expect(await call('projectAdd', { path })).toEqual(unchanged);
    });

    test('a path in no git repository is refused without folder, and nothing is registered', async () => {
      const path = await mkdtemp(join(host.home, 'plain-'));
      expect(await call('projectAdd', { path })).toEqual(refused('not_a_repository'));
      const { findCodebaseByDefaultCwd } = await import('../db/codebases');
      const { canonicalPath } = await import('@archon/paths/canonical-path');
      expect(await findCodebaseByDefaultCwd(await canonicalPath(path))).toBeNull();
    });

    test('a missing folder and a failing clone are refused with their reason', async () => {
      const missing = join(host.home, 'no-such-folder');
      expect(await call('projectAdd', { path: missing, folder: true })).toEqual(
        refused('registration_refused', { message: expect.stringContaining(missing) })
      );
      // Nothing listens on port 1, so the clone fails at once, without a network.
      expect(await call('projectAdd', { url: 'https://127.0.0.1:1/acme/widget.git' })).toEqual(
        refused('registration_refused', {
          message: expect.stringContaining('Failed to clone repository'),
        })
      );
    });

    test('a url with a path, neither, or folder with a url is input_invalid', async () => {
      for (const input of [
        { url: 'https://git.example/acme/app', path: host.home },
        {},
        { url: 'https://git.example/acme/app', folder: true },
      ])
        expect(await call('projectAdd', input)).toEqual(refused('input_invalid'));
    });

    test('a project is renamed by name; a taken name and an unknown project are refused', async () => {
      const [project, other] = [await registered('repo'), await registered('repo')];
      const name = `renamed-${String(projects)}`;
      expect(await call('projectRename', { project: project.name, name })).toEqual({
        ok: true,
        result: { project: { id: project.id, name } },
      });
      expect(await call('projectRename', { project: project.id, name: other.name })).toEqual(
        refused('name_taken')
      );
      // The name is a label, for a folder project too: the key stays the one it registered with.
      const folder = await registered('folder');
      const keyOf = async () => {
        const listed = await call('projectList', {});
        if (!listed.ok) throw new Error('projectList was refused');
        return projectOperationEntries.projectList.result
          .parse(listed.result)
          .projects.find(row => row.id === folder.id)?.key;
      };
      const key = await keyOf();
      expect(key).toStartWith('_folder/');
      expect(
        await call('projectRename', { project: folder.id, name: `${name}-folder` })
      ).toMatchObject({ ok: true });
      expect(await keyOf()).toBe(key);
      expect(await call('projectRename', { project: 'nowhere', name: 'any' })).toEqual(
        refused('unknown_project')
      );
    });

    test('a project is moved by name to its canonical path, and a repeat changes nothing', async () => {
      const project = await registered('folder');
      projects += 1;
      const target = realpathSync(await mkdtemp(join(host.home, `moved-${String(projects)}-`)));
      // The caller names the directory through a symlink; the move stores the directory itself.
      const link = join(host.home, `link-${String(projects)}`);
      symlinkSync(target, link);
      const landed = { id: project.id, name: project.name, path: target };
      expect(await call('projectMove', { project: project.name, path: link })).toEqual({
        ok: true,
        result: { project: landed, previousPath: project.default_cwd, moved: true },
      });
      const { getCodebase } = await import('../db/codebases');
      expect((await getCodebase(project.id))?.default_cwd).toBe(target);
      expect(await call('projectMove', { project: project.id, path: link })).toEqual({
        ok: true,
        result: { project: landed, previousPath: target, moved: false },
      });
    });

    test('a move to its own path records a remote that lost its SSH port, and no other change of remote', async () => {
      const { createCodebase, getCodebase } = await import('../db/codebases');
      const { default_cwd: path, id: unused } = await registered('repo');
      await call('projectRemove', { project: unused, force: true });
      const remoteIs = (url: string, verb = 'set-url') =>
        execFileSync('git', ['-C', path, 'remote', verb, 'origin', url]);
      const [from, to] = [
        'ssh://git@git.example:2222/acme/ported.git',
        'ssh://git@git.example/acme/ported.git',
      ];
      remoteIs(from, 'add');
      const project = await createCodebase({
        name: 'acme/ported',
        default_cwd: path,
        kind: 'repo',
        repository_url: from,
      });
      const move = () => call('projectMove', { project: project.id, path });
      const unmoved = {
        project: { id: project.id, name: project.name, path: realpathSync(path) },
        previousPath: path,
        moved: false,
      };
      remoteIs('ssh://git@git.example/acme/other.git');
      expect(await move()).toEqual({ ok: true, result: unmoved });
      expect((await getCodebase(project.id))?.repository_url).toBe(from);

      remoteIs(to);
      const holder = await createCodebase({
        name: 'acme/holder',
        default_cwd: await mkdtemp(join(host.home, 'holder-')),
        kind: 'repo',
        repository_url: 'git@git.example:acme/ported.git',
      });
      expect(await move()).toEqual(refused('remote_held'));
      expect((await getCodebase(project.id))?.repository_url).toBe(from);

      await call('projectRemove', { project: holder.id, force: true });
      expect(await move()).toEqual({ ok: true, result: { ...unmoved, remote: { from, to } } });
      expect((await getCodebase(project.id))?.repository_url).toBe(to);
    });

    test('a move to a missing path, a held checkout, no repository or other worktrees is refused', async () => {
      const [project, other] = [await registered('repo'), await registered('repo')];
      const move = (path: string) => call('projectMove', { project: project.id, path });
      expect(await move(join(host.home, 'no-such-directory'))).toEqual(refused('path_missing'));
      expect(await move(other.default_cwd)).toEqual(refused('path_held'));
      // A repository project moves only to a checkout.
      expect(await move(await mkdtemp(join(host.home, 'plain-')))).toEqual(
        refused('not_a_repository')
      );
      const checkout = realpathSync(await mkdtemp(join(host.home, 'renamed-checkout-')));
      execFileSync('git', ['init', '-q', checkout]);
      const config = join(checkout, '.archon', 'config.yaml');
      await mkdir(join(checkout, '.archon'));
      await writeFile(config, 'worktree:\n  path: .worktrees\n');
      expect(await move(checkout)).toEqual(refused('storage_would_move'));
      const { getCodebase } = await import('../db/codebases');
      expect((await getCodebase(project.id))?.default_cwd).toBe(project.default_cwd);
      // Under Archon's default worktree location, a checkout with another directory name is no
      // storage move: the project keeps the identity it was registered with.
      await rm(config);
      expect(await move(checkout)).toMatchObject({ ok: true, result: { moved: true } });
      expect((await getCodebase(project.id))?.storage_key).toBe(project.storage_key);
    });

    test('a project is removed and named with the checkout it leaves, and is then unknown', async () => {
      const project = await registered('repo');
      expect(await call('projectRemove', { project: project.id, force: true })).toEqual({
        ok: true,
        result: {
          removed: { id: project.id, name: project.name },
          keptCheckout: project.default_cwd,
        },
      });
      expect(await call('projectRemove', { project: project.id })).toEqual(
        refused('unknown_project')
      );
    });
  });
}
