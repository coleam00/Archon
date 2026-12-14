// @archon-test-isolated
/**
 * An item's later starts run on the config the item records, through a run's end, a hand
 * start, a fire and a rerun, until a start names another or `workflow config` sets one: real SQLite, every command and every start it hands off
 * run in this process, except the detached hand start, whose child is a real CLI process.
 */
import { describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { trackTempRoots } from '@archon/paths/test-utils';
import { route } from '../test-support/cli-route';
import {
  awaitCompletedRuns,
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
    ...['trigger', 'fire', '--binding', config],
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
    const [, , c] = await awaitCompletedRuns(fixture, 3);
    // A binding file whose own config is the install's: the item's config wins over it.
    const other = join(fixture.root, 'b.yaml');
    writeFileSync(other, 'env:\n  OTHER_PROOF: b\n');
    await fire(fixture, configuredBinding(fixture, 'again', other));
    // The detached child drains the host after its run completes, so it can take this start.
    const [, , , d] = await awaitCompletedRuns(fixture, 4);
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
    for (const run of [b, c, d, runs[4]])
      expect(runConfig(run)).toMatchObject(carried('item issue-1 (a.yaml)'));
  }, 60_000);

  test("a config set on the item is the next start's, and a restart keeps its own run's without changing the item's", async () => {
    const fixture = await makeFixture(track, 'item-config-set');
    const codex = join(fixture.root, 'codex.yaml');
    writeFileSync(codex, 'env:\n  CONFIG_PROOF: codex\n');
    await fixture.cli(route.run, [...runOn('stage-b', 'issue-1'), '--config', codex]);
    const [first] = completedRuns(fixture, 1);
    const claude = join(fixture.root, 'claude.yaml');
    writeFileSync(claude, 'env:\n  CONFIG_PROOF: claude\n');
    const [{ id: project }] = fixture.rows<{ id: string }>(
      `SELECT codebase_id AS id FROM remote_agent_workflow_runs WHERE id = '${first?.id}'`
    );
    await fixture.cli(route.config, [
      ...['workflow', 'config', '--project', project],
      ...['--item', 'issue-1', '--config', claude],
    ]);
    // A restart replays the config its run started with, and leaves the item's as set.
    await fixture.cli(route.run, [
      'workflow',
      'run',
      '--supersedes',
      String(first?.id),
      '--no-worktree',
    ]);
    await fixture.cli(route.run, runOn('stage-b', 'issue-1', 'p2'));
    const [, restarted, next] = completedRuns(fixture, 3);
    expect(runConfig(restarted).source?.label).toBe(`run ${first?.id} (codex.yaml)`);
    expect(runConfig(next).source?.label).toBe('item issue-1 (claude.yaml)');
  });

  test('a start on an item whose config record cannot be read is rejected, not run on defaults', async () => {
    const fixture = await makeFixture(track, 'item-unreadable');
    const config = join(fixture.root, 'a.yaml');
    writeFileSync(config, 'env:\n  CONFIG_PROOF: a\n');
    await fixture.cli(route.run, [...runOn('stage-b', 'issue-1'), '--config', config]);
    completedRuns(fixture, 1);
    const database = new Database(join(fixture.archonHome, 'archon.db'));
    try {
      database.query('UPDATE remote_agent_item_run_configs SET run_config = ?').run('{');
    } finally {
      database.close();
    }

    const fired = await fixture.attempt(route.trigger, [
      ...['trigger', 'fire', '--binding', fixture.fireConfig('again', 'stage-b', 'stage-b')],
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
      "The run config recorded on item 'issue-1' cannot be read"
    );
    expect(fixture.rows(RUNS_SQL)).toHaveLength(1);
  });

  test('a fire runs its starts on the config and models it names, and records both with the start', async () => {
    const fixture = await makeFixture(track, 'fire-overrides');
    const declared = join(fixture.root, 'declared.yaml');
    writeFileSync(declared, 'env:\n  CONFIG_PROOF: declared\n');
    const oneOff = join(fixture.root, 'one-off.yaml');
    writeFileSync(oneOff, 'env:\n  CONFIG_PROOF: one-off\n');
    const binding = configuredBinding(fixture, 'override', declared);
    // A model rebinding needs a provider to resolve against; the start's node is a bash one,
    // so no agent is ever spawned for it.
    writeFileSync(join(fixture.projectRoot, '.archon', 'config.yaml'), 'assistant: codex\n');
    const fireWith = (extra: string[]) =>
      fixture.attempt(route.trigger, [
        ...['trigger', 'fire', '--binding', binding],
        ...['--item', 'issue-1', '--inputs', inputsFile(fixture)],
        ...extra,
      ]);

    // The binding's own config starts the item the first time, as it always did.
    expect((await fireWith([])).exitCode).toBe(0);
    await fixture.settle();
    const [first] = completedRuns(fixture, 1);
    expect(runConfig(first)).toMatchObject({ source: { label: 'declared.yaml' } });

    // Fired with a layer of its own, the start runs on that instead of the item's config.
    const configured = await fireWith(['--config', oneOff, '--model', '@reviewer=large']);
    expect(configured.exitCode, configured.stderr).toBe(0);
    await fixture.settle();
    const [, second] = completedRuns(fixture, 2);
    expect(runConfig(second)).toMatchObject({
      source: { label: 'one-off.yaml' },
      keys: ['env.CONFIG_PROOF'],
    });
    // Both choices are stored beside the intent, so a retry needs no flags.
    expect(
      fixture
        .rows<{ start_overrides: string | null }>(
          'SELECT start_overrides FROM remote_agent_start_receipt_bindings WHERE start_overrides IS NOT NULL'
        )
        .map(row => JSON.parse(row.start_overrides ?? 'null'))
    ).toEqual([
      {
        config: { path: oneOff },
        models: { aliases: { '@reviewer': 'large' } },
      },
    ]);

    // A binding whose configSource has gone still starts when the fire names a layer: the
    // file a start does not use cannot fail it.
    rmSync(declared);
    const withoutDeclared = await fireWith(['--config', oneOff]);
    expect(withoutDeclared.exitCode, withoutDeclared.stderr).toBe(0);
    await fixture.settle();
    completedRuns(fixture, 3);

    // An unreadable layer, and a mapping that is not name=spec, fail the fire before it
    // records anything.
    const missing = await fireWith(['--config', join(fixture.root, 'gone.yaml')]);
    expect(missing.exitCode).not.toBe(0);
    expect(missing.stderr + missing.stdout).toContain('Unable to read run config');
    const malformed = await fireWith(['--model', 'large']);
    expect(malformed.exitCode).not.toBe(0);
    expect(malformed.stderr + malformed.stdout).toContain("Invalid --model 'large'");
    expect(
      fixture.rows<{ count: number }>('SELECT COUNT(*) AS count FROM remote_agent_start_receipts')
    ).toEqual([{ count: 3 }]);
  });

  test('a recorded delivery replays after its layer file is gone', async () => {
    const fixture = await makeFixture(track, 'replay-gone-layer');
    const declared = join(fixture.root, 'declared.yaml');
    writeFileSync(declared, 'env:\n  CONFIG_PROOF: declared\n');
    const oneOff = join(fixture.root, 'one-off.yaml');
    writeFileSync(oneOff, 'env:\n  CONFIG_PROOF: one-off\n');
    const binding = configuredBinding(fixture, 'replay', declared);
    const fireWith = (extra: string[]) =>
      fixture.attempt(route.trigger, [
        ...['trigger', 'fire', '--binding', binding],
        ...['--item', 'issue-1', '--inputs', inputsFile(fixture)],
        ...extra,
      ]);

    const accepted = await fireWith(['--config', oneOff, '--delivery-id', 'delivery-1']);
    expect(accepted.exitCode, accepted.stderr).toBe(0);
    await fixture.settle();
    completedRuns(fixture, 1);
    // The layer was read once, when it was still there. A retry of an accepted delivery must
    // not read it again: the receipt it kept is the answer, whatever the flags say now.
    rmSync(oneOff);
    const replay = await fireWith(['--config', oneOff, '--delivery-id', 'delivery-1']);
    expect(replay.exitCode, replay.stderr).toBe(0);
    expect(
      fixture.rows<{ count: number }>('SELECT COUNT(*) AS count FROM remote_agent_start_receipts')
    ).toEqual([{ count: 1 }]);
  });

  test('a timer written with --config still names its binding file', async () => {
    const fixture = await makeFixture(track, 'timer-alias');
    const declared = join(fixture.root, 'declared.yaml');
    writeFileSync(declared, 'env:\n  CONFIG_PROOF: declared\n');
    const binding = configuredBinding(fixture, 'alias', declared);
    // The spelling an installed timer's job carries, unchanged by the rename.
    const fired = await fixture.attempt(route.trigger, [
      ...['trigger', 'fire', '--config', binding],
      ...['--item', 'issue-1', '--inputs', inputsFile(fixture)],
    ]);
    expect(fired.exitCode, fired.stderr).toBe(0);
    expect(fired.stderr).toContain('as the binding file, as an installed timer writes it');
    await fixture.settle();
    const [run] = completedRuns(fixture, 1);
    expect(runConfig(run)).toMatchObject({ source: { label: 'declared.yaml' } });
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
    expect(runConfig(runs[3]).source?.label).toBe('item issue-1 (other.yaml)');
    expect(runConfig(runs[4])).toEqual({});
    // The supersession resolves its short prefix in the other project too, and takes the
    // config of that item.
    expect(runConfig(runs[5]).source?.label).toBe('item issue-1 (other.yaml)');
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
