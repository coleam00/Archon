// @archon-test-isolated
import { expect, mock, test } from 'bun:test';
import type { findRepoRoot } from '@archon/git';
const failure = new Error('sentinel Git failure');
const git = await import('@archon/git');
mock.module('@archon/git', () => ({
  ...git,
  findRepoRoot: mock<typeof findRepoRoot>(() => Promise.reject(failure)),
  trustRegisteredPath: mock(() => Promise.resolve()),
}));
const { localProjectTarget, ProjectKindDetectionError } = await import('./register-local-project');
test('Git detection failures preserve the original cause for an existing path', async () => {
  const codebases = { findCodebaseByDefaultCwd: async () => null };
  const error = await localProjectTarget(codebases, import.meta.dir).catch((e: unknown) => e);
  expect(error).toBeInstanceOf(ProjectKindDetectionError);
  if (!(error instanceof ProjectKindDetectionError)) throw new Error('Expected detection error');
  expect(error.cause).toBe(failure);
});
