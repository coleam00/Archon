// @archon-test-isolated
/**
 * A stage that finds out its item must wait for another one: it sets the condition with
 * `archon hold set --until-item` from its own node and ends, its next start is kept, and a
 * plain `workflow wake` starts it on the same branch once the awaited item has landed. Real git
 * and SQLite; the node calls this checkout's CLI, and every other command runs in this process.
 */
import { expect, test } from 'bun:test';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { trackTempRoots } from '@archon/paths/test-utils';
import { route, type CliRoute } from '../test-support/cli-route';
import {
  makeFixture,
  metadata,
  PROJECT,
  runs,
  settledRuns,
  startBuild,
} from '../test-support/checkout-handoff-fixture';

const track = trackTempRoots();

test('a stage holds its item until another lands; its next start waits, then runs on the same branch', async () => {
  const fixture = await makeFixture(track, 'until', 'true');
  const build = join(fixture.repo, '.archon', 'workflows', 'build.yaml');
  writeFileSync(
    build,
    readFileSync(build, 'utf8').replace(
      '      set -e\n',
      `      set -e\n      archon hold set --project ${PROJECT} --item issue-1 --until-item issue-2 --reason "needs its schema" > "${fixture.root}/set"\n`
    )
  );
  fixture.git('commit', '-qam', 'build waits');
  fixture.git('push', '-q', 'origin', 'main');
  fixture.bind('carry-on-after-build', 'build', 'built', 'carry-on');
  const ok = async (cliRoute: CliRoute, args: string[]): Promise<string> => {
    const done = await fixture.cli(cliRoute, args);
    if (done.exitCode !== 0) throw new Error(done.stderr || done.stdout);
    return done.stdout;
  };
  const inStore = (
    act: (
      store: ReturnType<
        typeof import('@archon/core/workflows/store-adapter')['createWorkflowStore']
      >,
      projectKey: string
    ) => Promise<unknown>
  ) =>
    fixture.outside(async () => {
      const { createWorkflowStore } = await import('@archon/core/workflows/store-adapter');
      const { listCodebaseClaims } = await import('@archon/core/db/codebases');
      const { projectRefOf } = await import('@archon/core/operations/attention-queue');
      const found = await projectRefOf({ listCodebaseClaims }, PROJECT);
      if (found.kind !== 'found') throw new Error('The project is not registered');
      await act(createWorkflowStore(), found.project.key);
    });
  await inStore((store, projectKey) =>
    store.recordItemTitle({ projectKey, key: 'issue-2', title: 'The schema' })
  );

  await startBuild(fixture);
  const [built] = await settledRuns(fixture, 1);
  expect(readFileSync(join(fixture.root, 'set'), 'utf8')).toContain('issue-2 is open');
  expect(built?.status).toBe('completed');
  const worktree = built?.working_path ?? '';
  const branch = fixture.git('-C', worktree, 'branch', '--show-current');

  // Neither a wake pass nor a cleanup starts it or takes the checkout it goes on in.
  await ok(route.wake, ['workflow', 'wake']);
  await ok(route.isolation, ['isolation', 'cleanup', '--days', '0']);
  await fixture.settle();
  expect(runs(fixture)).toHaveLength(1);
  expect(existsSync(worktree)).toBe(true);
  const read = await ok(route.item, ['item', 'get', '--project', PROJECT, '--item', 'issue-1']);
  expect(read).toContain('which waits for item issue-2 to land [issue-2 is open]');

  // The awaited item ends without landing: a person is asked, by its name.
  await ok(route.item, [
    ...['item', 'end', '--project', PROJECT, '--item', 'issue-2', '--reason', 'dropped'],
  ]);
  const attention = await ok(route.attention, ['workflow', 'attention', '--all', '--json']);
  expect((JSON.parse(attention) as { items: unknown[] }).items).toEqual([
    expect.objectContaining({
      kind: 'unmet_hold',
      item: expect.objectContaining({ key: 'issue-1' }),
      until: { kind: 'item_landed', item: expect.objectContaining({ key: 'issue-2' }) },
      why: 'issue-2 ended without a merge',
    }),
  ]);

  // It lands after all. The next pass removes the condition and starts what it kept.
  await inStore((store, projectKey) =>
    store.recordItemMerge({
      projectKey,
      key: 'issue-2',
      change: 'https://example.com/pull/2',
      commit: null,
      at: new Date().toISOString(),
      via: 'cli',
      fromRun: null,
    })
  );
  await ok(route.wake, ['workflow', 'wake']);
  const [, carriedOn] = await settledRuns(fixture, 2);
  expect([carriedOn?.workflow_name, carriedOn?.status]).toEqual(['carry-on', 'completed']);
  expect(carriedOn?.working_path).toBe(worktree);
  expect(metadata(carriedOn).checkout_handoff).toMatchObject({ runId: built?.id, branch });
  expect(fixture.git('log', '--format=%s', `main..${branch}`).split('\n')).toEqual([
    'carry on',
    expect.stringMatching(/^build /),
  ]);
  expect(await ok(route.hold, ['hold', 'list'])).toContain('No hold is set.');
});
