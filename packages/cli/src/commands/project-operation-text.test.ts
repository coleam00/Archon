import { expect, test } from 'bun:test';
import { PROJECT_OPERATION_TEXT } from './project-operation-text';
import { operationTextStore } from '../test-support/operation-text-store';

const store = operationTextStore();

test('an add tells a new project from one already registered, where nothing changed', async () => {
  const project = {
    id: 'p-1',
    name: 'app',
    kind: 'repo' as const,
    key: 'acme/app',
    path: '/work/app',
    baseBranch: null,
  };
  const add = (registered: boolean) =>
    PROJECT_OPERATION_TEXT.projectAdd.text({ project, registered }, store);
  const added = await add(true);
  const repeated = await add(false);
  for (const fact of ['app', 'p-1', 'repo', 'acme/app', '/work/app']) {
    expect(added).toContain(fact);
    expect(repeated).toContain(fact);
  }
  expect(added).not.toContain('nothing changed');
  expect(repeated).toContain('nothing changed');
});

test('a move that recorded another remote names the old and the new address', async () => {
  const remote = { from: 'ssh://git@git.test:2222/a/b', to: 'ssh://git@git.test/a/b' };
  const text = await PROJECT_OPERATION_TEXT.projectMove.text(
    {
      project: { id: 'p-1', name: 'app', path: '/work/app' },
      previousPath: '/work/app',
      moved: false,
      remote,
    },
    store
  );
  expect(text).toContain(remote.from);
  expect(text).toContain(remote.to);
  expect(text).not.toContain('nothing changed');
});

test('a move names the worktrees it reconnected and why others are not, also at the same path', async () => {
  const move = (worktrees: object) =>
    PROJECT_OPERATION_TEXT.projectMove.text(
      {
        project: { id: 'p-1', name: 'app', path: '/work/app' },
        previousPath: '/work/app',
        moved: false,
        ...worktrees,
      },
      store
    );
  expect(await move({})).toContain('nothing changed');
  const text = await move({
    reconnectedWorktrees: ['/trees/a'],
    unlinkedWorktrees: [{ path: '/trees/b', reason: 'Its repository is gone.' }],
  });
  expect(text).not.toContain('nothing changed');
  for (const fact of ['/trees/a', '/trees/b', 'Its repository is gone.'])
    expect(text).toContain(fact);
});

test('a removal names every folder it left on disk', async () => {
  const text = await PROJECT_OPERATION_TEXT.projectRemove.text(
    {
      removed: { id: 'p-1', name: 'app' },
      keptCheckout: '/work/app',
      keptStorage: '/home/workspaces/app',
      keptWorktrees: { reason: 'They may hold work.', paths: ['/trees/a', '/trees/b'] },
    },
    store
  );
  for (const fact of ['app', '/work/app', '/home/workspaces/app', 'They may hold work.'])
    expect(text).toContain(fact);
  expect(text).toContain('/trees/a');
  expect(text).toContain('/trees/b');
});
