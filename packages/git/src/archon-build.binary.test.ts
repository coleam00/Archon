// @archon-test-isolated
import { expect, mock, test } from 'bun:test';
import * as bundled from '@archon/paths/bundled-build';

test('a binary names the version and commit embedded in it', async () => {
  mock.module('@archon/paths/bundled-build', () => ({
    ...bundled,
    BUNDLED_IS_BINARY: true,
    BUNDLED_VERSION: '9.8.7',
    BUNDLED_GIT_COMMIT: 'abc1234',
  }));
  const { archonBuild } = await import('./archon-build');

  expect(await archonBuild()).toEqual({
    version: '9.8.7',
    commit: { sha: 'abc1234', committedAt: null },
  });
});
