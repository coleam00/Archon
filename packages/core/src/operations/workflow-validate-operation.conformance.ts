/**
 * The workflow check's conformance fixtures: every surface finds the same problems in the same
 * files of a project, says which version of them it read, and reads another checkout only when it
 * is one of the project's.
 */
import { beforeAll, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { sameDirectory } from '@archon/paths/canonical-path';
import type { ConformanceHost, SurfaceOutcome } from './operation.conformance';

const workflow = (name: string, after = ''): string =>
  `name: ${name}\ndescription: A fixture.\nnodes:\n  - id: first\n    bash: "true"\n${after}`;
/** A second node that waits for a node the workflow does not have. */
const DANGLING = '  - id: second\n    bash: "true"\n    depends_on: [absent]\n';

export function workflowValidateConformance(host: ConformanceHost): void {
  describe('workflow check', () => {
    const { call } = host;
    const PROJECT = 'checked';
    let checkout: string;
    let commit: string;

    const git = (...args: string[]): string =>
      execFileSync('git', ['-C', checkout, ...args], { encoding: 'utf8' }).trim();
    const write = (root: string, name: string, after?: string): Promise<void> =>
      writeFile(join(root, '.archon', 'workflows', `${name}.yaml`), workflow(name, after));
    /** The result a workflow with a dangling dependency gives. */
    const dangling = (name: string) =>
      expect.objectContaining({
        workflowName: name,
        filename: `${name}.yaml`,
        valid: false,
        issues: [
          expect.objectContaining({ level: 'error', message: expect.stringContaining('absent') }),
        ],
      });
    const fine = expect.objectContaining({ workflowName: 'fine', valid: true });
    /** Git names the checkout, and on Windows spells it differently than `join` does. */
    const expectChecked = async (outcome: SurfaceOutcome, root: string): Promise<void> => {
      const { result } = outcome as { result: { checked: { checkout: string } } };
      expect(await sameDirectory(result.checked.checkout, root)).toBe(true);
    };

    // The project: `fine` committed, `broken` written since and not committed.
    beforeAll(async () => {
      checkout = join(host.home, 'checked');
      await mkdir(join(checkout, '.archon', 'workflows'), { recursive: true });
      await write(checkout, 'fine');
      git('init', '-q', '-b', 'main');
      git('add', '.');
      git('-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-q', '-m', 'fine');
      commit = git('rev-parse', 'HEAD');
      await write(checkout, 'broken', DANGLING);
      const { createCodebase } = await import('../db/codebases');
      await createCodebase({ name: PROJECT, default_cwd: checkout });
    });

    test('a check names each problem and the version of the files it read', async () => {
      const outcome = await call('workflowValidate', { project: PROJECT });
      expect(outcome).toEqual({
        ok: true,
        result: {
          checked: {
            checkout: expect.any(String),
            commit,
            uncommitted: [{ path: '.archon/workflows/broken.yaml', change: 'added' }],
          },
          results: [dangling('broken'), fine],
          summary: {
            total: 2,
            valid: 1,
            errors: 1,
            warnings: 0,
            unchecked: expect.any(Number),
          },
        },
      });
      await expectChecked(outcome, checkout);
    });

    test('a named workflow is reported alone, and an unknown name is refused', async () => {
      expect(await call('workflowValidate', { project: PROJECT, workflow: 'fine' })).toMatchObject({
        ok: true,
        result: { results: [fine], summary: { total: 1, errors: 0 } },
      });
      expect(await call('workflowValidate', { project: PROJECT, workflow: 'fin' })).toEqual({
        ok: false,
        refusal: expect.objectContaining({
          code: 'unknown_workflow',
          suggestions: expect.arrayContaining(['fine']),
          available: expect.arrayContaining(['broken', 'fine']),
        }),
      });
    });

    test("a worktree of the project is checked when it is named, and no other project's folder", async () => {
      const worktree = join(host.home, 'checked-worktree');
      git('worktree', 'add', '-q', '-b', 'side', worktree);
      await write(worktree, 'elsewhere', DANGLING);
      const outcome = await call('workflowValidate', { project: PROJECT, checkout: worktree });
      expect(outcome).toMatchObject({
        ok: true,
        result: { results: [dangling('elsewhere'), fine] },
      });
      await expectChecked(outcome, worktree);
      // The home is the checkout of another project.
      for (const outside of [host.home, join(host.home, 'nowhere')])
        expect(
          await call('workflowValidate', { project: PROJECT, checkout: outside })
        ).toMatchObject({ ok: false, refusal: { code: 'unknown_checkout' } });
    });
  });
}
