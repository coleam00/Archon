// @archon-test-isolated
/**
 * Waits for a pull request on an install that only runs `workflow wake`: no event source is
 * configured and no server runs. The forge is a plugin whose pull requests the test moves by
 * writing a file. Real git and SQLite; a node calls this checkout's CLI, and every other command
 * runs in this process.
 */
import { expect, test } from 'bun:test';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { trackTempRoots } from '@archon/paths/test-utils';
import { route, type CliRoute } from '../test-support/cli-route';
import {
  type Fixture,
  makeFixture,
  metadata,
  PROJECT,
  runs,
  settledRuns,
  startBuild,
} from '../test-support/checkout-handoff-fixture';

const track = trackTempRoots();
const PLUGIN = resolve(import.meta.dir, '../../../forge/src/fixtures/pull-request-plugin.ts');
const url = (number: number): string => `https://forge.test/acme/app/pull/${String(number)}`;

/** The fixture with the forge installed in its home, and what a test does to both. */
async function withForge(label: string) {
  const fixture = await makeFixture(track, label, 'true');
  const state = join(fixture.root, 'pulls.json');
  writeFileSync(
    join(fixture.home, 'config.yaml'),
    `forge: ${JSON.stringify({
      scanPath: false,
      plugins: [
        {
          plugin: 'pulls',
          command: process.execPath,
          args: ['--no-env-file', PLUGIN, '--state', state],
        },
      ],
    })}\n`
  );
  const forge = (states: Record<number, string>): void =>
    writeFileSync(state, JSON.stringify(states));
  forge({});
  const done = async (cliRoute: CliRoute, args: string[]) => {
    const output = await fixture.cli(cliRoute, args);
    if (output.exitCode !== 0) throw new Error(output.stderr || output.stdout);
    return output;
  };
  const ok = async (cliRoute: CliRoute, args: string[]) => (await done(cliRoute, args)).stdout;
  return {
    fixture,
    forge,
    ok,
    /** How many times the forge was asked about a pull request. */
    reads: () =>
      existsSync(`${state}.reads`)
        ? readFileSync(`${state}.reads`, 'utf8').trim().split('\n').length
        : 0,
    /** The one thing that runs: a wake pass, once every read is due again. Returns its log. */
    wake: async (): Promise<string> => {
      await fixture.outside(async () => {
        const { getDatabase } = await import('@archon/core/db/connection');
        await getDatabase().query('UPDATE remote_agent_pull_request_reads SET next_read_at = $1', [
          new Date(0).toISOString(),
        ]);
      });
      const { stderr } = await done(route.wake, ['workflow', 'wake']);
      await fixture.settle();
      return stderr;
    },
  };
}

/** Make `build` run `command` from its own node, and hand its end to `carry-on`. */
function buildRuns(fixture: Fixture, command: string): void {
  const build = join(fixture.repo, '.archon', 'workflows', 'build.yaml');
  writeFileSync(
    build,
    readFileSync(build, 'utf8').replace('      set -e\n', `      set -e\n      ${command}\n`)
  );
  fixture.git('commit', '-qam', 'build waits');
  fixture.git('push', '-q', 'origin', 'main');
  fixture.bind('carry-on-after-build', 'build', 'built', 'carry-on');
}

test('a stage waits for a pull request through a close, a refused read and a reopen; its next start then runs on the same branch', async () => {
  const { fixture, forge, ok, wake, reads } = await withForge('until-pr');
  buildRuns(
    fixture,
    `archon hold set --project ${PROJECT} --item issue-1 --until-pull-request ${url(5)} > "${fixture.root}/set"`
  );
  await startBuild(fixture);
  const [built] = await settledRuns(fixture, 1);
  expect(built?.status).toBe('completed');
  expect(readFileSync(join(fixture.root, 'set'), 'utf8')).toContain('the pull request is open');
  const worktree = built?.working_path ?? '';
  const branch = fixture.git('-C', worktree, 'branch', '--show-current');

  // Another item waits for the same pull request, and a pass still reads it once.
  await ok(route.hold, [
    ...['hold', 'set', '--project', PROJECT, '--item', 'issue-9', '--until-pull-request', url(5)],
  ]);
  const before = reads();
  await wake();
  expect(reads()).toBe(before + 1);
  expect(runs(fixture)).toHaveLength(1);

  forge({ 5: 'closed' });
  await wake();
  const attention = await ok(route.attention, ['workflow', 'attention', '--all', '--json']);
  expect((JSON.parse(attention) as { items: unknown[] }).items).toContainEqual(
    expect.objectContaining({
      kind: 'unmet_hold',
      item: expect.objectContaining({ key: 'issue-1' }),
      until: { kind: 'pull_request_merged', pullRequest: url(5) },
      cause: { kind: 'pull_request_closed' },
    })
  );
  expect(
    await ok(route.item, ['item', 'get', '--project', PROJECT, '--item', 'issue-1'])
  ).toContain(
    `Waiting for:\n  pull request ${url(5)} to merge: the pull request was closed without merging`
  );

  forge({ 5: 'down' });
  const failing = (await wake()).split('\n').filter(line => line.includes('read_failing'));
  expect(failing).toEqual([expect.stringContaining(url(5))]);
  expect(failing[0]).toContain('authorization');
  expect(failing[0]).not.toContain('login refused');
  for (const read of [
    await ok(route.hold, ['hold', 'list']),
    await ok(route.item, ['item', 'get', '--project', PROJECT, '--item', 'issue-1']),
  ]) {
    expect(read).toContain(url(5));
    expect(read).toContain('login refused');
    expect(read).toMatch(/read at \d{4}-/);
  }
  expect(runs(fixture)).toHaveLength(1);

  forge({ 5: 'merged' });
  expect(await wake()).toContain('awaited_pull_request.read_recovered');
  const [, carriedOn] = await settledRuns(fixture, 2);
  expect([carriedOn?.workflow_name, carriedOn?.status]).toEqual(['carry-on', 'completed']);
  expect(carriedOn?.working_path).toBe(worktree);
  expect(metadata(carriedOn).checkout_handoff).toMatchObject({ runId: built?.id, branch });
  expect(await ok(route.hold, ['hold', 'list'])).toContain('No hold is set.');
});

test('an item held until another lands starts after a person merges that item’s pull request on the forge', async () => {
  const { fixture, forge, ok, wake } = await withForge('until-by-hand');
  await ok(route.item, [
    ...['item', 'title-set', '--project', PROJECT, '--item', 'issue-2', '--title', 'The schema'],
  ]);
  await fixture.outside(async () => {
    const { createWorkflowStore } = await import('@archon/core/workflows/store-adapter');
    const { listCodebaseClaims } = await import('@archon/core/db/codebases');
    const { projectRefOf } = await import('@archon/core/operations/attention-queue');
    const found = await projectRefOf({ listCodebaseClaims }, PROJECT);
    if (found.kind !== 'found') throw new Error('The project is not registered');
    await createWorkflowStore().recordItemChange({
      projectKey: found.project.key,
      key: 'issue-2',
      change: url(6),
      number: null,
      fromRun: null,
    });
  });
  buildRuns(
    fixture,
    `archon hold set --project ${PROJECT} --item issue-1 --until-item issue-2 > /dev/null`
  );
  await startBuild(fixture);
  await settledRuns(fixture, 1);
  await wake();
  expect(runs(fixture)).toHaveLength(1);

  forge({ 6: 'merged' });
  await wake();
  const [, carriedOn] = await settledRuns(fixture, 2);
  expect([carriedOn?.workflow_name, carriedOn?.status]).toEqual(['carry-on', 'completed']);
  expect(fixture.rows('SELECT via FROM remote_agent_item_merges')).toEqual([{ via: 'engine' }]);
});
