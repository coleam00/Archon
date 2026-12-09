import { expect, test } from 'bun:test';
import { mkdir, mkdtemp, realpath, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { removeTempTree } from '@archon/paths/test-utils';
import { resolveCheckoutPath } from './checkout-path';
import { createFileWorkflowStore } from './file-store/store';

// Worktree removal and the lease join a run to its worktree record by the path text, so a run
// in a directory a worktree record names records the record's spelling, whichever it was given.
test('a run records the spelling of the worktree record that names its directory', async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'archon-checkout-path-')));
  try {
    const [real, link, other] = [join(root, 'real'), join(root, 'link'), join(root, 'other')];
    await mkdir(real);
    await mkdir(other);
    // 'junction' is the Windows link type that needs no elevation; POSIX ignores it.
    await symlink(real, link, 'junction');
    await symlink(other, join(root, 'other-link'), 'junction');
    const store = await createFileWorkflowStore({
      root: join(root, 'store'),
      listReusableCheckouts: async () => [
        { codebaseId: 'codebase', branch: 'b', workingPath: link },
      ],
    });
    for (const cwd of [real, link]) {
      expect(await resolveCheckoutPath(store, cwd)).toEqual({
        path: link,
        spellings: [link, real],
      });
    }
    // A directory no record names is recorded in canonical form.
    expect(await resolveCheckoutPath(store, join(root, 'other-link'))).toEqual({
      path: other,
      spellings: [other],
    });
  } finally {
    await removeTempTree(root);
  }
});
