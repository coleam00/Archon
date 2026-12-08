// @archon-test-isolated
/**
 * A `result_of` input resolves in an installed pack, from a value supplied by hand, or from
 * a project's pack settings on a detached start; with no item and no value it is refused.
 * Real SQLite, every command in this process through its CLI route except the two detached
 * starts, which spawn the CLI: what it prints, and the run process it forks, are the subject.
 */
import { expect, test } from 'bun:test';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { trackTempRoots } from '@archon/paths/test-utils';
import { packTreePath, receiptPath } from '@archon/plugin-manifest/store';
import { route } from '../test-support/cli-route';
import {
  AGAIN,
  detail,
  type Fixture,
  itemRuns,
  makeFixture,
  historyReader,
  reader,
  run,
  STAGE_A,
  STAGE_B,
} from '../test-support/item-results-fixture';

const track = trackTempRoots();

/** Install a pack as `acme/stages`, the way `archon plugin add` leaves it; each file an entrypoint. */
function installPack(fixture: Fixture, workflowFiles: Record<string, string>): void {
  const pluginsDir = join(fixture.home, 'plugins');
  const id = 'acme/stages';
  const commit = 'a'.repeat(40);
  const manifest = {
    schemaVersion: 1,
    kind: 'workflow-pack',
    name: 'stages',
    description: 'stages',
    entrypoints: Object.fromEntries(
      Object.keys(workflowFiles).map(name => [name, `${name}/${name}.yaml`])
    ),
  };
  const tree = packTreePath(pluginsDir, id, commit);
  mkdirSync(tree, { recursive: true });
  writeFileSync(join(tree, 'archon-plugin.json'), JSON.stringify(manifest));
  for (const [name, body] of Object.entries(workflowFiles)) {
    mkdirSync(join(tree, name), { recursive: true });
    writeFileSync(join(tree, name, `${name}.yaml`), body);
  }
  const receipt = receiptPath(pluginsDir, id);
  mkdirSync(join(receipt, '..'), { recursive: true });
  writeFileSync(
    receipt,
    JSON.stringify({
      schemaVersion: 1,
      id,
      manifest,
      commit,
      installedAt: new Date(0).toISOString(),
    })
  );
}

test("an installed pack's bare result_of reads that pack's own workflow (#6357)", async () => {
  // The project has its own `stage-a`, which the pack's bare `stage-a` must not read.
  const fixture = await makeFixture(track, 'installed', { 'stage-a': STAGE_A });
  installPack(fixture, {
    'stage-a': STAGE_A,
    'stage-c': reader('stage-c', 'stage-a'),
    'reads-project': reader('reads-project', 'stage-b'),
    again: AGAIN,
    history: historyReader('history', 'stage-a'),
  });
  writeFileSync(join(fixture.projectRoot, '.archon', 'workflows', 'stage-b.yaml'), STAGE_B);
  await fixture.cli(route.run, run('acme/stages:stage-a', 'tag=pack'));
  await fixture.cli(route.run, run('stage-a', 'tag=project'));
  await fixture.cli(route.run, run('stage-b'));
  const [packA, , projectB] = await itemRuns(fixture);

  const output = await fixture.cli(route.run, run('acme/stages:stage-c'));
  expect(output).toContain(`result of \`acme/stages:stage-a\` run \`${String(packA?.id)}\``);
  // A name the pack does not hold reads the project's workflow, as before.
  const outside = await fixture.cli(route.run, run('acme/stages:reads-project'));
  expect(outside).toContain(`result of \`stage-b\` run \`${String(projectB?.id)}\``);
  await fixture.cli(route.run, run('acme/stages:again'));
  await fixture.cli(route.run, run('acme/stages:again'));

  const runs = await itemRuns(fixture);
  const value = async (index: number): Promise<unknown> =>
    (await detail(fixture, runs[index]?.id)).terminal_record.returns.value;
  expect(await value(3)).toEqual({ read: { tag: 'pack', pad: '' } });
  expect(await value(4)).toEqual({ read: { done: true } });
  expect(await value(5)).toEqual({ round: 1 });
  expect(await value(6)).toEqual({ round: 2 });
  // A bare history_of reads the pack's own runs too, not the project's `stage-a`.
  await fixture.cli(route.run, run('acme/stages:history'));
  const historyRun = (await itemRuns(fixture)).at(-1);
  const history = (await detail(fixture, historyRun?.id)).terminal_record.returns.value as {
    rounds: { run_id: string }[];
  };
  expect(history.rounds.map(round => round.run_id)).toEqual([String(packA?.id)]);
});

test('a reader with no item is refused before it starts, unless the value is supplied', async () => {
  const fixture = await makeFixture(track, 'no-item');
  const refused = await fixture.attempt(route.run, ['workflow', 'run', 'stage-c', '--no-worktree']);
  expect(refused.exitCode).not.toBe(0);
  expect(`${refused.stdout}${refused.stderr}`).toContain(
    "reads input 'prior' from result_of 'stage-a', which resolves from the run's item"
  );
  // No node ran: the run was cancelled before its claim.
  expect(fixture.rows().map(row => row.status)).toEqual(['cancelled']);
  // A detached start is refused in the result it prints, before its child is forked. The
  // spawned CLI is the subject: the refusal reaches stdout as JSON with a failing exit code.
  const detached = await fixture.spawnCli([
    ...['workflow', 'run', 'stage-c', '--no-worktree', '--detach', '--json'],
  ]);
  expect(detached.exitCode).not.toBe(0);
  const refusal = JSON.parse(detached.stdout) as { ok: boolean; error: string };
  expect(refusal.ok).toBe(false);
  expect(refusal.error).toContain(
    "reads input 'prior' from result_of 'stage-a', which resolves from the run's item"
  );
  expect(fixture.rows().map(row => row.status)).toEqual(['cancelled', 'cancelled']);

  await fixture.cli(route.run, [
    ...['workflow', 'run', 'stage-c', '--no-worktree'],
    ...['--input', 'prior="supplied"'],
  ]);
  const supplied = fixture.rows()[2];
  expect(supplied?.status).toBe('completed');
  expect((await detail(fixture, supplied?.id)).terminal_record.returns.value).toEqual({
    read: 'supplied',
  });
});

test('a detached reader with no item starts when its project pack settings supply the value', async () => {
  const fixture = await makeFixture(track, 'pack-setting', {});
  const pack = join(fixture.projectRoot, '.archon', 'workflows', 'kit');
  mkdirSync(join(pack, 'kit-reader'), { recursive: true });
  writeFileSync(join(pack, 'kit-reader', 'kit-reader.yaml'), reader('kit-reader', 'stage-a'));
  mkdirSync(join(pack, '.pack'), { recursive: true });
  writeFileSync(join(pack, '.pack', 'pack.yaml'), 'inputs:\n  prior: { type: string }\n');
  mkdirSync(join(fixture.projectRoot, '.archon', 'packs'), { recursive: true });
  writeFileSync(
    join(fixture.projectRoot, '.archon', 'packs', 'kit.yaml'),
    `settings:\n  prior: '"from-project"'\n`
  );
  // The process boundary: the spawned CLI forks the run's own process and prints its ack.
  const started = await fixture.spawnCli([
    ...['workflow', 'run', 'kit-reader', '--no-worktree', '--detach', '--json'],
  ]);
  expect(started.exitCode, started.stderr).toBe(0);
  const ack = JSON.parse(started.stdout) as { ok: boolean; runId: string };
  expect(ack.ok).toBe(true);
  await fixture.attempt(route.wait, ['workflow', 'wait', ack.runId]);
  expect((await detail(fixture, ack.runId)).terminal_record.returns.value).toEqual({
    read: 'from-project',
  });
});
