import { afterAll, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { removeTempTree } from '@archon/paths/test-utils';
import type { Codebase } from '../schemas/codebase';
import { ProjectRegistrationError } from '../handlers/clone';
import { setProjectBaseBranch } from './project-base-branch';

// Setting a branch the project's reachable remote has, or lacks, is proved end to end on both
// stores in packages/cli/src/commands/project.test.ts.
describe('setProjectBaseBranch', () => {
  const root = mkdtempSync(join(tmpdir(), 'archon-set-base-branch-'));
  // A checkout with no remote: nothing can say whether the branch exists.
  execFileSync('git', ['init', '-q', root]);
  afterAll(() => removeTempTree(root));

  function store(row: Codebase) {
    const writes: unknown[] = [];
    return {
      writes,
      codebases: {
        updateCodebase: async (_target: unknown, data: Partial<Codebase>) => {
          writes.push(data);
          Object.assign(row, data);
        },
        getCodebase: async () => ({ ...row }),
      },
    };
  }

  function row(kind: Codebase['kind'], default_branch: string | null = 'main'): Codebase {
    return {
      id: 'cb-1',
      name: 'acme/widget',
      kind,
      default_cwd: root,
      default_branch,
      repository_url: null,
      ai_assistant_type: null,
      commands: {},
      created_at: new Date(),
      updated_at: new Date(),
    };
  }

  test('pins a branch when no remote can refuse it, and null clears it', async () => {
    const project = row('repo');
    const { codebases } = store(project);
    expect((await setProjectBaseBranch(codebases, project, 'release')).default_branch).toBe(
      'release'
    );
    expect((await setProjectBaseBranch(codebases, project, null)).default_branch).toBeNull();
  });

  test('refuses a folder project and an invalid branch name, writing nothing', async () => {
    for (const [project, branch] of [
      [row('folder', null), 'main'],
      [row('repo'), 'bad..name'],
    ] as const) {
      const { codebases, writes } = store(project);
      await expect(setProjectBaseBranch(codebases, project, branch)).rejects.toBeInstanceOf(
        ProjectRegistrationError
      );
      expect(writes).toEqual([]);
    }
  });
});
