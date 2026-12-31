// @archon-test-isolated
import { beforeEach, describe, expect, test } from 'bun:test';
import { join, resolve, sep } from 'node:path';
import { projectStoreContract } from '../test/project-store-contract';
import { useScratchHomeDatabase } from '../test/scratch-home-database';
import { moveProjectRemedy } from '../utils/codebase-path';
import {
  CodebaseNotFoundError,
  createCodebase,
  findCodebaseByDefaultCwd,
  findCodebaseByPathPrefix,
  findCodebaseByRepoUrl,
  getCodebase,
  updateCodebase,
} from './codebases';
import { getDatabase } from './connection';

useScratchHomeDatabase();

/** Store a row as it is given, past the checks registration makes. */
async function storeRow(id: string, defaultCwd: string): Promise<void> {
  await getDatabase().query(
    'INSERT INTO remote_agent_codebases (id, name, default_cwd) VALUES ($1, $1, $2)',
    [id, defaultCwd]
  );
}

projectStoreContract();

test('an absolute path reads back in the spelling it was registered with', async () => {
  const path = resolve('project') + sep + '..' + sep + 'project' + sep;
  const { id } = await createCodebase({ name: 'project', default_cwd: path, kind: 'folder' });
  expect((await getCodebase(id))?.default_cwd).toBe(path);
});

const LEGACY_URL = 'https://github.com/user/repo';
for (const [reader, read] of [
  ['getCodebase', () => getCodebase('legacy')],
  ['findCodebaseByRepoUrl', () => findCodebaseByRepoUrl(LEGACY_URL)],
  ['findCodebaseByDefaultCwd', () => findCodebaseByDefaultCwd('projects/repo')],
] as const) {
  test(`${reader} rejects a relative stored path without guessing`, async () => {
    const name = 'Client "Ops"';
    await getDatabase().query(
      'INSERT INTO remote_agent_codebases (id, name, default_cwd, repository_url) VALUES ($1, $2, $3, $4)',
      ['legacy', name, 'projects/repo', LEGACY_URL]
    );
    await expect(read()).rejects.toThrow(moveProjectRemedy(name));
  });
}

test('another database error is not reported as an unknown project', async () => {
  await storeRow('project', '/workspace/project');
  await getDatabase().query(
    `CREATE TRIGGER refuse_update BEFORE UPDATE ON remote_agent_codebases
     BEGIN SELECT RAISE(ABORT, 'update refused'); END`
  );
  const error = await updateCodebase(
    { id: 'project', name: 'project' },
    { default_cwd: '/path' }
  ).catch((e: unknown) => e);
  expect(error).toBeInstanceOf(Error);
  expect(error).not.toBeInstanceOf(CodebaseNotFoundError);
  expect((error as Error).message).toContain('update refused');
});

describe('findCodebaseByPathPrefix', () => {
  // Build fixture paths with join() so they use the platform separator:
  // stored default_cwd values come from resolve()/realpath() and are always
  // platform-native, and the implementation compares against path.sep.
  // Hardcoded POSIX literals fail the boundary check on Windows.
  const P = (...segments: string[]): string => join('/x', ...segments);

  test('never interprets a relative stored path as ownership', async () => {
    await storeRow('legacy', 'projects/repo');
    for (const cwd of ['projects/repo/subdir', resolve('projects/repo/subdir')]) {
      expect(await findCodebaseByPathPrefix(cwd)).toBeNull();
    }
  });

  test('ranks by the normalized root, not a stored spelling padded with separators', async () => {
    await storeRow('padded', `${P('platform')}${sep.repeat(8)}`);
    await storeRow('svc', P('platform', 'svc'));
    expect((await findCodebaseByPathPrefix(P('platform', 'svc', 'deep')))?.id).toBe('svc');
  });

  describe('among several projects', () => {
    beforeEach(async () => {
      await storeRow('plat', P('platform'));
      await storeRow('stag', P('platform-staging'));
      await storeRow('under', P('my_app'));
      await storeRow('svc', P('platform', 'svc-a'));
    });

    for (const path of ['projects/repo', '', './repo', '~/repo']) {
      test(`ignores unrelated legacy path ${JSON.stringify(path)} when ranking ancestors`, async () => {
        await storeRow('legacy', path);
        expect((await findCodebaseByPathPrefix(P('platform', 'svc-a', 'deep')))?.id).toBe('svc');
      });
    }

    test('matches an exact default_cwd', async () => {
      expect((await findCodebaseByPathPrefix(P('platform')))?.id).toBe('plat');
    });

    test('matches the nearest ancestor directory on a separator boundary', async () => {
      expect((await findCodebaseByPathPrefix(P('platform', 'svc-a', 'deep')))?.id).toBe('svc');
    });

    test('does NOT match a sibling that merely shares a name prefix', async () => {
      expect((await findCodebaseByPathPrefix(P('platform-staging')))?.id).toBe('stag');
      expect(await findCodebaseByPathPrefix(P('platform-other'))).toBeNull();
    });

    test('does NOT treat an underscore in default_cwd as a wildcard', async () => {
      // …/myXapp would match …/my_app under SQL LIKE (_ = any char); it must not.
      expect(await findCodebaseByPathPrefix(P('myXapp'))).toBeNull();
    });

    test('does NOT match a path that climbs out of a codebase with ..', async () => {
      const path = `${P('platform')}${sep}..${sep}secret`;
      expect(await findCodebaseByPathPrefix(path)).toBeNull();
    });

    test('matches the codebase root spelled with a trailing separator', async () => {
      expect((await findCodebaseByPathPrefix(`${P('platform')}${sep}`))?.id).toBe('plat');
    });
  });
});
