// @archon-test-isolated
/**
 * An item's later starts run on the config the item was started with, through a run's end,
 * a hand start, a fire and a rerun: real SQLite, every command and every start it hands off
 * run in this process, except the detached hand start, whose child is a real CLI process.
 */
import { describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { trackTempRoots } from '@archon/paths/test-utils';
import { route } from '../test-support/cli-route';
import {
  completedRuns,
  type Fixture,
  makeFixture,
  RUN_ENDED,
  type RunRow,
  RUNS_SQL,
  runOn,
  STAGE_B,
} from '../test-support/run-ended-fixture';

const track = trackTempRoots();

const runConfig = (run: RunRow | undefined): { source?: { label: string }; keys?: string[] } =>
  (JSON.parse(run?.metadata ?? '{}') as { run_config?: object }).run_config ?? {};

const inputsFile = (fixture: Fixture): string => {
  const path = join(fixture.root, 'inputs.json');
  writeFileSync(path, JSON.stringify({ plan: 'p', issue: 'i' }));
  return path;
};

/** A fire-only binding file for `stage-b` that launches with its own `configSource`. */
const configuredBinding = (fixture: Fixture, name: string, config: string): string => {
  const path = fixture.fireConfig(name, 'stage-b', 'stage-b');
  const file = JSON.parse(readFileSync(path, 'utf8'));
  file.binding.launch.configSource = config;
  writeFileSync(path, JSON.stringify(file));
  return path;
};

const fire = async (fixture: Fixture, config: string): Promise<void> => {
  await fixture.cli(route.trigger, [
    ...['trigger', 'fire', '--config', config],
    ...['--item', 'issue-1', '--inputs', inputsFile(fixture)],
  ]);
  await fixture.settle();
};

describe("an item's later starts", () => {
  test('run on the config the item was started with, through a run end, a hand start, a fire and a rerun', async () => {
    const fixture = await makeFixture(track, 'item-config');
    fixture.bind('build-after-plan', RUN_ENDED);
    const config = join(fixture.root, 'a.yaml');
    writeFileSync(config, 'env:\n  CONFIG_PROOF: a\n');
    await fixture.cli(route.run, [...runOn('stage-a', 'issue-1'), '--config', config]);
    await fixture.settle();
    const [a, b] = completedRuns(fixture, 2);
    // A detached hand start on the item naming no config, as the SDLC pack's re-triage
    // launches intake. Its child is a CLI process, which the spawned CLI forks.
    const detached = await fixture.spawnCli([
      ...runOn('stage-b', 'issue-1', 'p2'),
      ...['--detach', '--json'],
    ]);
    expect(detached.exitCode, detached.stderr).toBe(0);
    for (let waited = 0; waited < 30_000; waited += 50) {
      const runs = fixture.rows<RunRow>(RUNS_SQL);
      if (runs.length === 3 && runs.every(run => run.status === 'completed')) break;
      await Bun.sleep(50);
    }
    const [, , c] = completedRuns(fixture, 3);
    // A binding file whose own config is the install's: the item's config wins over it.
    const other = join(fixture.root, 'b.yaml');
    writeFileSync(other, 'env:\n  OTHER_PROOF: b\n');
    await fire(fixture, configuredBinding(fixture, 'again', other));
    const [, , , d] = completedRuns(fixture, 4);
    // A rerun that names no item inherits the one of the run it supersedes, and its config,
    // also when it names that run by a short prefix.
    await fixture.cli(route.run, [
      ...['workflow', 'run', 'stage-b', '--no-worktree'],
      ...['--supersedes', String(d?.id).slice(0, 8)],
      ...['--input', 'plan=p3', '--input', 'issue=i1'],
    ]);
    const runs = completedRuns(fixture, 5);

    const carried = (label: string) => ({ source: { label }, keys: ['env.CONFIG_PROOF'] });
    expect(runConfig(a)).toMatchObject(carried('a.yaml'));
    expect(runConfig(b)).toMatchObject(carried(`run ${a?.id} (a.yaml)`));
    expect(runConfig(c)).toMatchObject(carried(`run ${b?.id} (run ${a?.id} (a.yaml))`));
    expect(runConfig(d)).toMatchObject(
      carried(`run ${c?.id} (run ${b?.id} (run ${a?.id} (a.yaml)))`)
    );
    expect(runConfig(runs[4]).source?.label).toBe(`run ${d?.id} (${runConfig(d).source?.label})`);
    expect(runConfig(runs[4]).keys).toEqual(['env.CONFIG_PROOF']);
  }, 60_000);

  test('a start on an item whose latest run cannot be read is rejected, not run on defaults', async () => {
    const fixture = await makeFixture(track, 'item-unreadable');
    const config = join(fixture.root, 'a.yaml');
    writeFileSync(config, 'env:\n  CONFIG_PROOF: a\n');
    await fixture.cli(route.run, [...runOn('stage-b', 'issue-1'), '--config', config]);
    const [first] = completedRuns(fixture, 1);
    const database = new Database(join(fixture.archonHome, 'archon.db'));
    try {
      database
        .query('UPDATE remote_agent_workflow_runs SET metadata = ? WHERE id = ?')
        .run('{', String(first?.id));
    } finally {
      database.close();
    }

    const fired = await fixture.attempt(route.trigger, [
      ...['trigger', 'fire', '--config', fixture.fireConfig('again', 'stage-b', 'stage-b')],
      ...['--item', 'issue-1', '--inputs', inputsFile(fixture)],
    ]);
    expect(fired.exitCode).not.toBe(0);
    expect(
      fixture.rows<{ preparation_status: string; preparation_error: string }>(
        'SELECT preparation_status, preparation_error FROM remote_agent_start_receipt_bindings'
      )
    ).toEqual([{ preparation_status: 'rejected', preparation_error: 'run_configuration_failed' }]);
    // A hand start is refused the same way.
    const hand = await fixture.attempt(route.run, runOn('stage-b', 'issue-1', 'p2'));
    expect(hand.exitCode).not.toBe(0);
    expect(hand.stderr + hand.stdout).toContain(
      `Run ${first?.id}, the most recent on item 'issue-1'`
    );
    expect(fixture.rows(RUNS_SQL)).toHaveLength(1);
  });

  test('a start naming another project with --project takes the config of the item in that project', async () => {
    const fixture = await makeFixture(track, 'item-other-project');
    // A second repository, registered by a start from inside it, with its own item-1.
    const other = join(fixture.root, 'other');
    mkdirSync(join(other, '.archon', 'workflows'), { recursive: true });
    writeFileSync(join(other, '.archon', 'workflows', 'stage-b.yaml'), STAGE_B);
    expect(Bun.spawnSync(['git', 'init', '-q'], { cwd: other }).exitCode).toBe(0);
    const start = async (config: string, cwd: string[], item: string) => {
      writeFileSync(config, 'env:\n  CONFIG_PROOF: x\n');
      await fixture.cli(route.run, [
        ...runOn('stage-b', item, 'p', 'i'),
        ...cwd,
        ...['--config', config],
      ]);
    };
    await start(join(fixture.root, 'other.yaml'), ['--cwd', other], 'issue-1');
    // The invocation's own project holds the same key, and a key the other project lacks.
    await start(join(fixture.root, 'own.yaml'), [], 'issue-1');
    await start(join(fixture.root, 'own.yaml'), [], 'issue-2');
    const [otherRun] = completedRuns(fixture, 3);
    const [{ id: otherProject }] = fixture.rows<{ id: string }>(
      `SELECT codebase_id AS id FROM remote_agent_workflow_runs WHERE id = '${otherRun?.id}'`
    );

    const startInOther = (args: string[]) =>
      fixture.cli(route.run, [
        ...['workflow', 'run', 'stage-b', '--no-worktree', '--project', otherProject],
        ...args,
        ...['--input', 'plan=p', '--input', 'issue=i'],
      ]);
    await startInOther(['--item', 'issue-1']);
    await startInOther(['--item', 'issue-2']);
    await startInOther(['--supersedes', String(otherRun?.id).slice(0, 8)]);
    const runs = completedRuns(fixture, 6);

    const otherKey = `SELECT project_key FROM remote_agent_items i JOIN remote_agent_workflow_runs r ON r.item_id = i.id WHERE r.id = '${otherRun?.id}'`;
    const written = fixture.rows<{ key: string; inOther: number }>(
      `SELECT i.key, i.project_key = (${otherKey}) AS inOther FROM remote_agent_workflow_runs r JOIN remote_agent_items i ON r.item_id = i.id ORDER BY r.started_at, r.rowid`
    );
    expect(written.slice(3)).toEqual([
      { key: 'issue-1', inOther: 1 },
      { key: 'issue-2', inOther: 1 },
      { key: 'issue-1', inOther: 1 },
    ]);
    expect(runConfig(runs[3]).source?.label).toBe(`run ${otherRun?.id} (other.yaml)`);
    expect(runConfig(runs[4])).toEqual({});
    // The supersession resolves its short prefix in the other project too, and takes the
    // config of that item's latest run.
    expect(runConfig(runs[5]).source?.label).toBe(
      `run ${runs[3]?.id} (${runConfig(runs[3]).source?.label})`
    );
  });

  test("an item started on no config keeps none, and a binding's config applies while it has none", async () => {
    const fixture = await makeFixture(track, 'item-no-config');
    fixture.bind('build-after-plan', RUN_ENDED);
    await fixture.cli(route.run, runOn('stage-a', 'issue-1'));
    await fixture.settle();
    expect(completedRuns(fixture, 2).map(runConfig)).toEqual([{}, {}]);

    const config = join(fixture.root, 'b.yaml');
    writeFileSync(config, 'env:\n  CONFIG_PROOF: b\n');
    await fire(fixture, configuredBinding(fixture, 'configured', config));
    expect(runConfig(completedRuns(fixture, 3)[2]).source?.label).toBe('b.yaml');
  });
});
