// @archon-test-isolated
/**
 * Firing a trigger file again with the delivery id of a start that was refused, whose run was
 * abandoned, or that is under way or done: the fire answers for where that start stands now, and
 * the action it names starts the work once. Real SQLite; every command and every start it hands
 * off run in this process, but for the fires a workflow's script makes, which are the real CLI.
 */
import { describe, expect, test } from 'bun:test';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { trackTempRoots } from '@archon/paths/test-utils';
import { writeArchonDb } from '../test-support/archon-db';
import type { CommandOutput } from '../test-support/command';
import { route } from '../test-support/cli-route';
import { queuedStarts } from '../test-support/in-process-executor';
import {
  type Fixture,
  makeFixture,
  type RunRow,
  RUNS_SQL,
  runOf,
} from '../test-support/run-ended-fixture';
import { NO_BUNDLED_DEFAULTS } from '../test-support/trigger-store-fixture';
import { startIdOf } from '../test-support/start-id';

const track = trackTempRoots();

/** A fixture without the bundled workflows, whose `orders` is what the fired file starts. */
async function ordersFixture(label: string, written = true): Promise<Fixture> {
  const fixture = await makeFixture(track, label);
  writeFileSync(join(fixture.projectRoot, '.archon', 'config.yaml'), NO_BUNDLED_DEFAULTS);
  if (written) writeOrders(fixture);
  return fixture;
}

const writeOrders = (fixture: Fixture, bash = 'echo read'): void =>
  writeFileSync(
    join(fixture.projectRoot, '.archon', 'workflows', 'orders.yaml'),
    `name: orders\ndescription: Read an order.\nworktree: { enabled: false }\nnodes:\n  - id: read\n    bash: ${bash}\n`
  );

const receiptIds = (fixture: Fixture) =>
  fixture
    .rows<{ id: string }>('SELECT id FROM remote_agent_start_receipts ORDER BY rowid')
    .map(({ id }) => id);
const runs = (fixture: Fixture) => fixture.rows<RunRow>(RUNS_SQL);

/** Fires `config` with delivery id `order-1`. */
const fireOf = (fixture: Fixture, config: string) => () =>
  fixture.attempt(route.trigger, [
    ...['trigger', 'fire', '--binding', config, '--delivery-id', 'order-1'],
  ]);

/** The receipt and run a successful fire printed. */
function printed({ exitCode, stdout, stderr }: CommandOutput) {
  expect(exitCode, stderr).toBe(0);
  const receipt = JSON.parse(stdout) as {
    id: string;
    bindings: [{ run: { id: string; status: string } | null }];
  };
  return { receipt: receipt.id, run: receipt.bindings[0].run };
}

/** Runs `archon <command>` as a failed fire printed it, found by its first words. */
function follow(fixture: Fixture, { stderr }: CommandOutput, verb: string) {
  const command = stderr.match(new RegExp(`archon (${verb} [^\\n(]*)`))?.[1];
  if (command === undefined) throw new Error(`No '${verb}' in: ${stderr}`);
  return fixture.cli(route.retry, command.trim().split(' '));
}

describe('a delivery fired again', () => {
  test('fails while its start stands refused, and answers for the retry that started it', async () => {
    const fixture = await ordersFixture('again-refused', false);
    const fire = fireOf(fixture, fixture.fireConfig('order', 'orders', 'orders'));
    const first = await fire();
    const [refused = ''] = receiptIds(fixture);
    const again = await fire();
    for (const { exitCode, stdout, stderr } of [first, again]) {
      expect(exitCode).toBe(2);
      expect(stdout).toBe('');
      expect(stderr).toContain("workflow 'orders' is not in this project");
      expect(stderr).toContain(`archon start retry --start ${startIdOf(fixture, refused)}`);
      expect(stderr).toContain("a repeat of delivery id 'order-1'");
    }
    expect(receiptIds(fixture)).toEqual([refused]);
    const args = ['--binding', fixture.fireConfig('order', 'orders', 'orders'), '--json'];
    const json = await fixture.attempt(route.trigger, [
      ...['trigger', 'fire', '--delivery-id', 'order-1', ...args],
    ]);
    expect(json.exitCode).toBe(2);
    expect(JSON.parse(json.stdout)).toEqual({
      ok: false,
      refusal: {
        code: 'refused',
        message: expect.stringContaining('was refused, so nothing runs'),
        startId: startIdOf(fixture, refused),
        receiptId: refused,
      },
    });

    writeOrders(fixture);
    await follow(fixture, again, 'start retry');
    const [run, ...others] = runs(fixture);
    expect(others).toEqual([]);
    const [, retry = ''] = receiptIds(fixture);
    expect(printed(await fire())).toEqual({
      receipt: retry,
      run: expect.objectContaining({ id: run?.id, status: 'pending' }),
    });
    await fixture.settle();
    expect(printed(await fire()).run).toMatchObject({ id: run?.id, status: 'completed' });
    expect(queuedStarts()).toEqual([]);
    expect(runs(fixture)).toHaveLength(1);
    expect(receiptIds(fixture)).toEqual([refused, retry]);
  });

  test('fails once its run was abandoned, and answers for the restart that replaced it', async () => {
    const fixture = await ordersFixture('again-abandoned');
    const fire = fireOf(fixture, fixture.fireConfig('order', 'orders', 'orders'));
    const { run: abandoned } = printed(await fire());
    const id = abandoned?.id ?? '';
    await fixture.cli(route.retry, ['workflow', 'abandon', '--run', id]);
    const dead = await fire();
    expect(dead.exitCode).toBe(1);
    expect(dead.stderr).toContain(`Run ${id} `);
    expect(dead.stderr).toContain('was cancelled');
    expect(dead.stderr).not.toContain('is admitted');

    await follow(fixture, dead, 'workflow restart');
    const [, restarted] = runs(fixture);
    expect(printed(await fire()).run).toMatchObject({ id: restarted?.id, status: 'pending' });

    // The abandoned run's hand-off is still in this process's queue; only the restart runs.
    await fixture.settleOutputs();
    expect(printed(await fire()).run).toMatchObject({ id: restarted?.id, status: 'completed' });
    expect(runs(fixture)).toHaveLength(2);
  });

  test("names no restart once its cancelled run was on a pull request's head", async () => {
    const fixture = await ordersFixture('again-head');
    const fire = fireOf(fixture, fixture.fireConfig('order', 'orders', 'orders'));
    const id = printed(await fire()).run?.id ?? '';
    await fixture.cli(route.retry, ['workflow', 'abandon', '--run', id]);
    writeArchonDb(fixture.archonHome, database =>
      database
        .query(
          `UPDATE remote_agent_workflow_runs
              SET metadata = json_set(metadata, '$.pr_head', json('{"pr":{"number":7}}'))
            WHERE id = ?`
        )
        .run(id)
    );
    const dead = await fire();
    expect(dead.exitCode).toBe(1);
    expect(dead.stderr).toContain('was cancelled');
    expect(dead.stderr).toContain('start it again with a new event its binding matches');
    expect(dead.stderr).not.toContain('workflow restart');
  });

  test('fails once its run failed, and leads with the resume that goes on with it', async () => {
    const fixture = await ordersFixture('again-failed', false);
    writeOrders(fixture, 'test -f repaired');
    const fire = fireOf(fixture, fixture.fireConfig('order', 'orders', 'orders'));
    const { run } = printed(await fire());
    const id = run?.id ?? '';
    await fixture.settleOutputs();
    const dead = await fire();
    expect(dead.exitCode).toBe(1);
    expect(dead.stderr).toContain(`Run ${id} `);
    expect(dead.stderr).toContain("Bash node 'read' failed");
    const [resume, restart] = ['resume', 'restart'].map(verb =>
      dead.stderr.indexOf(`archon workflow ${verb} --run ${id}`)
    );
    expect(resume).toBeGreaterThan(-1);
    expect(restart).toBeGreaterThan(resume ?? 0);
  });

  test('says its start was refused at a start limit the first time too, and how to grant one more', async () => {
    const fixture = await ordersFixture('again-limit');
    const config = fixture.fireConfig('order', 'orders', 'orders');
    const file = JSON.parse(readFileSync(config, 'utf8')) as { binding: Record<string, unknown> };
    file.binding.limit = { name: 'orders', starts: 1 };
    writeFileSync(config, JSON.stringify(file));
    const onItem = (delivery: string) =>
      fixture.attempt(route.trigger, [
        ...['trigger', 'fire', '--binding', config, '--item', 'issue-1'],
        ...['--delivery-id', delivery],
      ]);
    printed(await onItem('one'));
    const limited = await onItem('two');
    expect(limited.exitCode).toBe(2);
    expect(limited.stdout).toBe('');
    const [, receipt = ''] = receiptIds(fixture);
    expect(limited.stderr).toContain(
      `archon start retry --start ${startIdOf(fixture, receipt)} --grant`
    );
  });

  test("fails the script that fires it, through the node's own retry", async () => {
    const fixture = await ordersFixture('again-script', false);
    const config = fixture.fireConfig('order', 'orders', 'orders');
    writeFileSync(
      join(fixture.projectRoot, '.archon', 'workflows', 'intake.yaml'),
      `name: intake
description: Start an order.
mutates_checkout: false
nodes:
  - id: start
    runtime: bun
    retry: { max_attempts: 1, delay_ms: 1000, on_error: all }
    script: |
      import { emit, trigger } from 'archon:script';
      emit(trigger.fire(${JSON.stringify(config)}, {}, { deliveryId: 'order-1' }));
`
    );
    await fixture.cli(route.run, runOf('intake'));
    await fixture.settleOutputs();
    const [intake, ...others] = runs(fixture);
    expect(others).toEqual([]);
    expect(intake).toMatchObject({ workflow_name: 'intake', status: 'failed' });
    const [, refused = '', ...more] = receiptIds(fixture);
    expect(more).toEqual([]);
    const shown = await fixture.cli(route.get, ['workflow', 'get', intake?.id ?? '', '--json']);
    expect(shown).toContain('was refused, so nothing runs');
    expect(shown).toContain(`archon start retry --start ${startIdOf(fixture, refused)}`);
  });
});
