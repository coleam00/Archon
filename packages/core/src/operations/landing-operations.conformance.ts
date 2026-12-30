/**
 * The landing operation's conformance fixtures: every surface (core called directly, the CLI,
 * HTTP) runs them through its own transport, from `runOperatorConformance`, and must return the
 * same result, or the same refusal, for the same input. Who may record a landing is the table's
 * admin check, proven for every admin entry by `operator-permissions.conformance`. How a run
 * starts from the recorded branch is `workflow-item-landing-base.integration.spec`'s.
 */
import { describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdtemp } from 'node:fs/promises';
import { join } from 'node:path';
import type { Codebase } from '../schemas/codebase';
import type { ConformanceHost } from './operation.conformance';

export function landingConformance(host: ConformanceHost): void {
  describe('landing operations', () => {
    const { call } = host;
    const refused = (code: string) => ({
      ok: false as const,
      refusal: expect.objectContaining({ code, message: expect.stringMatching(/\S/) }),
    });
    const git = (cwd: string, ...args: string[]): string =>
      execFileSync('git', ['-C', cwd, '-c', 'user.email=t@e.com', '-c', 'user.name=T', ...args], {
        encoding: 'utf8',
      }).trim();

    let projects = 0;
    /**
     * A registered project over a fresh checkout whose `origin` is a bare repository with one
     * commit on main, or, with `remote: 'missing'`, a path where no repository is.
     */
    async function registered(remote: 'bare' | 'missing' = 'bare') {
      projects += 1;
      const root = await mkdtemp(join(host.home, `landing-${String(projects)}-`));
      const checkout = join(root, `checkout-${String(projects)}`);
      const bare = join(root, 'remote.git');
      execFileSync('git', ['init', '-q', '-b', 'main', checkout]);
      git(checkout, 'commit', '-q', '--allow-empty', '-m', 'base');
      if (remote === 'bare') {
        execFileSync('git', ['init', '-q', '--bare', '-b', 'main', bare]);
        git(checkout, 'remote', 'add', 'origin', bare);
        git(checkout, 'push', '-q', 'origin', 'main');
      } else git(checkout, 'remote', 'add', 'origin', join(root, 'missing.git'));
      const { createCodebase } = await import('../db/codebases');
      const { projectRefForCodebase } = await import('./attention-queue');
      const codebase: Codebase = await createCodebase({
        name: `landing-${String(projects)}`,
        default_cwd: checkout,
      });
      return {
        id: codebase.id,
        name: codebase.name,
        key: projectRefForCodebase(codebase).key,
        checkout,
        bare,
      };
    }
    const landingOf = async (projectKey: string, key: string) => {
      const found = await host.store.getItemRuns(projectKey, key);
      return found === null ? null : host.store.getItemLanding(found.item.id);
    };
    const remoteHas = (bare: string, branch: string): string =>
      git(bare, 'for-each-ref', '--format=%(objectname)', `refs/heads/${branch}`);

    test('a landing on a key nothing named writes the item, and recording again replaces it', async () => {
      const project = await registered();
      const item = { projectKey: project.key, key: 'landing-new' };
      const landing = (branch: string) => ({
        branch,
        recordedAt: expect.any(String),
        fromRun: null,
      });
      expect(
        await call('landingRecord', {
          project: project.name,
          item: 'landing-new',
          branch: 'feat/a',
        })
      ).toEqual({ ok: true, result: { landing: landing('feat/a'), item, create: null } });
      expect(await landingOf(project.key, 'landing-new')).toEqual(landing('feat/a'));
      expect(
        await call('landingRecord', {
          project: project.name,
          item: 'landing-new',
          branch: 'feat/b',
        })
      ).toEqual({ ok: true, result: { landing: landing('feat/b'), item, create: null } });
      expect(await landingOf(project.key, 'landing-new')).toEqual(landing('feat/b'));
      // Recording alone does not read the remote: neither branch exists there.
      expect(remoteHas(project.bare, 'feat/a')).toBe('');
    });

    test('a start point creates the branch on the remote before recording it; a branch already there is left where it is', async () => {
      const project = await registered();
      const tip = git(project.bare, 'rev-parse', 'main');
      const input = {
        project: project.name,
        item: 'landing-create',
        branch: 'feat/created',
        from: 'origin/main',
      };
      expect(await call('landingRecord', input)).toEqual({
        ok: true,
        result: {
          landing: expect.objectContaining({ branch: 'feat/created' }),
          item: { projectKey: project.key, key: 'landing-create' },
          create: { remote: 'origin', status: 'created', commit: tip },
        },
      });
      expect(remoteHas(project.bare, 'feat/created')).toBe(tip);
      // The start point now descends from the branch, so a plain push would fast-forward it.
      git(project.checkout, 'commit', '-q', '--allow-empty', '-m', 'ahead');
      git(project.checkout, 'push', '-q', 'origin', 'main');
      expect(await call('landingRecord', input)).toEqual({
        ok: true,
        result: expect.objectContaining({ create: { remote: 'origin', status: 'exists' } }),
      });
      expect(remoteHas(project.bare, 'feat/created')).toBe(tip);
      expect(await landingOf(project.key, 'landing-create')).toMatchObject({
        branch: 'feat/created',
      });
    });

    test("a project whose stored path is not absolute is refused with its repair, and does not stop another's create", async () => {
      const [broken, healthy] = [await registered(), await registered()];
      const { getDatabase } = await import('../db/connection');
      const { deleteCodebase } = await import('../db/codebases');
      await getDatabase().query(
        "UPDATE remote_agent_codebases SET default_cwd = 'code/broken' WHERE id = $1",
        [broken.id]
      );
      try {
        const create = (project: string) =>
          call('landingRecord', {
            project,
            item: 'landing-beside',
            branch: 'feat/y',
            from: 'main',
          });
        expect(await create(healthy.name)).toMatchObject({
          ok: true,
          result: { create: { status: 'created' } },
        });
        const outcome = await create(broken.name);
        expect(outcome).toEqual(refused('create_failed'));
        if (outcome.ok) throw new Error('The create was not refused.');
        expect(outcome.refusal.message).toContain('archon project move');
        expect(await landingOf(broken.key, 'landing-beside')).toBeNull();
      } finally {
        await deleteCodebase(broken.id);
      }
    });

    test('a start point naming no commit is unknown_start_point, and nothing is created or recorded', async () => {
      const project = await registered();
      expect(
        await call('landingRecord', {
          project: project.name,
          item: 'landing-unknown',
          branch: 'feat/nowhere',
          from: 'origin/no-such-branch',
        })
      ).toEqual(refused('unknown_start_point'));
      expect(remoteHas(project.bare, 'feat/nowhere')).toBe('');
      expect(await landingOf(project.key, 'landing-unknown')).toBeNull();
    });

    test('a remote that cannot take the branch is create_failed, which says nothing was recorded', async () => {
      const project = await registered('missing');
      const outcome = await call('landingRecord', {
        project: project.name,
        item: 'landing-failed',
        branch: 'feat/x',
        from: 'main',
      });
      expect(outcome).toEqual(refused('create_failed'));
      if (outcome.ok) throw new Error('The create was not refused.');
      expect(outcome.refusal.message).toEndWith('Nothing was recorded.');
      expect(await landingOf(project.key, 'landing-failed')).toBeNull();
    });

    test('a name git refuses as a branch is input_invalid, and an unknown project unknown_project', async () => {
      const project = await registered();
      expect(
        await call('landingRecord', {
          project: project.name,
          item: 'landing-bad',
          branch: 'feat/*',
        })
      ).toEqual(refused('input_invalid'));
      expect(await landingOf(project.key, 'landing-bad')).toBeNull();
      expect(
        await call('landingRecord', { project: 'nowhere', item: 'landing-bad', branch: 'main' })
      ).toEqual(refused('unknown_project'));
    });
  });
}
