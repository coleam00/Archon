// @archon-test-isolated
/**
 * A hand start on no item that waited under a hold and was refused once it was lifted is listed
 * in attention, since its caller was told only that it waits; one refused while its caller waited
 * or followed it is not. One held and not refused keeps its id to its run. Real SQLite; every command but the follower runs in this process.
 */
import { expect, test } from 'bun:test';
import { rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { trackTempRoots } from '@archon/paths/test-utils';
import { writeArchonDb } from '../test-support/archon-db';
import { type CliRoute, route } from '../test-support/cli-route';
import { type Fixture, makeFixture, QUICK, runOf } from '../test-support/run-ended-fixture';

const track = trackTempRoots();

const ATTENTION = ['workflow', 'attention', '--all'];
const workflowFile = (fixture: Fixture) =>
  join(fixture.projectRoot, '.archon', 'workflows', 'quick.yaml');
const retryOf = (startId: string) => `archon start retry --start ${startId}`;

/** The receipts and reasons of the refused starts attention lists, in receipt order. */
async function listed(fixture: Fixture) {
  const { items } = JSON.parse(await fixture.cli(route.attention, [...ATTENTION, '--json'])) as {
    items: { kind: string; start?: { receiptId: string; reason: string } }[];
  };
  return items
    .filter(item => item.kind === 'refused_start')
    .map(({ start }) => [start?.receiptId, start?.reason])
    .sort();
}

/** `count` hand starts recorded under an install hold, whose workflow is then removed. */
async function heldThenBroken(label: string, count: number) {
  const fixture = await makeFixture(track, label);
  await fixture.cli(route.hold, ['hold', 'set', '--install']);
  for (let started = 0; started < count; started += 1)
    expect(await fixture.cli(route.run, runOf('quick'))).toContain('waits');
  rmSync(workflowFile(fixture));
  const starts = fixture.rows<{ id: string; start_id: string; host_id: string }>(
    `SELECT r.id, b.start_id, b.host_id FROM remote_agent_start_receipts r
       JOIN remote_agent_start_receipt_bindings b ON b.receipt_id = r.id ORDER BY r.id`
  );
  expect(starts).toHaveLength(count);
  expect(await listed(fixture)).toEqual([]);
  return { fixture, starts };
}

test('held hand starts refused by the withdrawal are each listed, and retrying one removes only it', async () => {
  const { fixture, starts } = await heldThenBroken('held-withdrawn', 2);
  await fixture.attempt(route.hold, ['hold', 'withdraw', '--install']);
  expect(await listed(fixture)).toEqual(starts.map(({ id }) => [id, 'workflow_unknown']));
  const text = await fixture.cli(route.attention, ATTENTION);
  expect(text).toContain("workflow 'quick' is not in this project");
  for (const start of starts) expect(text).toContain(retryOf(start.start_id));
  // Each stands alone: no later start of the shared binding answers it.
  expect(text).toContain('this clears when it is retried');
  expect(text).not.toContain('newest start');

  writeFileSync(workflowFile(fixture), QUICK);
  const [retried, other] = starts;
  await fixture.cli(route.retry, ['start', 'retry', '--start', retried?.id ?? '']);
  expect(await listed(fixture)).toEqual([[other?.id, 'workflow_unknown']]);
});

test('a refused hand start nobody wants leaves the list by the command its entry prints, and starts nothing', async () => {
  const { fixture, starts } = await heldThenBroken('held-dismissed', 2);
  await fixture.attempt(route.hold, ['hold', 'withdraw', '--install']);
  const [dropped, other] = starts;
  const printed = `archon start withdraw --start ${dropped?.start_id ?? ''}`;
  const text = await fixture.cli(route.attention, ATTENTION);
  expect(text).toContain(printed);
  expect(text).not.toContain('its trigger file is unchanged');

  await fixture.cli(route.withdraw, [...printed.split(' ').slice(1), '--as', 'ana']);
  expect(await listed(fixture)).toEqual([[other?.id, 'workflow_unknown']]);
  expect(fixture.rows('SELECT id FROM remote_agent_start_receipts')).toHaveLength(2);
  expect(fixture.rows('SELECT id FROM remote_agent_resource_start_requests')).toEqual([]);
  expect(fixture.rows('SELECT id FROM remote_agent_workflow_runs')).toEqual([]);

  const inspected = JSON.parse(
    await fixture.cli(route.start, ['start', 'inspect', dropped?.id ?? ''])
  ) as { bindings: unknown[] };
  expect(inspected.bindings).toMatchObject([
    {
      withdrawn: true,
      withdrawal: { via: 'cli', by: { declared: 'ana' }, at: expect.any(String) },
      refusal: { reason: 'workflow_unknown' },
    },
  ]);
});

test('a held hand start another process refuses in its drain is listed', async () => {
  const { fixture, starts } = await heldThenBroken('held-drained', 1);
  // Another process withdrew the hold: nothing here drained the start.
  writeArchonDb(fixture.archonHome, db => db.run('DELETE FROM remote_agent_install_hold'));
  const [start] = starts;
  await fixture.attempt(route.trigger, ['trigger', 'drain', '--host', start?.host_id ?? '']);
  expect(await listed(fixture)).toEqual([[start?.id, 'workflow_unknown']]);
  expect(await fixture.cli(route.attention, ATTENTION)).toContain(retryOf(start?.start_id ?? ''));
});

test('a followed run that waited and is refused prints the reason and the retry, and is not listed', async () => {
  const fixture = await makeFixture(track, 'held-followed');
  await fixture.cli(route.hold, ['hold', 'set', '--install']);
  const following = fixture.spawnCli(runOf('quick'));
  const waiting = () =>
    fixture.rows<{ start_id: string }>(
      'SELECT b.start_id FROM remote_agent_start_receipts r JOIN remote_agent_start_receipt_bindings b ON b.receipt_id = r.id WHERE r.answer_owed = TRUE'
    );
  // The follow begins once the operation has answered that the start waits.
  const deadline = Date.now() + 15_000;
  while (waiting().length === 0 && Date.now() < deadline) await Bun.sleep(50);
  const [start] = waiting();
  rmSync(workflowFile(fixture));
  await fixture.attempt(route.hold, ['hold', 'withdraw', '--install']);
  const followed = await following;
  expect(followed.exitCode).toBe(2);
  expect(followed.stderr).toContain("workflow 'quick' is not in this project");
  expect(followed.stderr).toContain(retryOf(start?.start_id ?? ''));
  expect(await listed(fixture)).toEqual([]);
});

test('a hand start refused while its caller waits is not listed', async () => {
  const fixture = await makeFixture(track, 'refused-at-once');
  rmSync(workflowFile(fixture));
  const refused = await fixture.attempt(route.run, runOf('quick'));
  expect(refused.exitCode).not.toBe(0);
  expect(refused.stderr).toContain('quick');
  expect(fixture.rows('SELECT id FROM remote_agent_start_receipts')).toHaveLength(1);
  expect(await listed(fixture)).toEqual([]);
});

test('the id printed when a start is recorded under a hold is the id of its run once the hold is withdrawn', async () => {
  const fixture = await makeFixture(track, 'held-one-id');
  await fixture.cli(route.hold, ['hold', 'set', '--install']);
  const started = JSON.parse(await fixture.cli(route.run, [...runOf('quick'), '--json'])) as {
    startId: string;
    status: string;
    runId: string | null;
  };
  const { startId } = started;
  expect(started).toMatchObject({ startId: expect.any(String), status: 'pending', runId: null });

  const read = async (cliRoute: CliRoute, ...args: string[]) =>
    JSON.parse(await fixture.cli(cliRoute, args));
  expect(await read(route.start, 'start', 'inspect', startId)).toMatchObject({
    startId,
    start: { status: 'pending' },
    workflow: 'quick',
    request: null,
    run: null,
  });
  expect(await read(route.get, 'workflow', 'get', startId, '--json')).toMatchObject({
    id: startId,
    status: 'pending',
  });
  const ids = async () =>
    (await read(route.trigger, 'trigger', 'list')).map(({ starts }: { starts: unknown }) => starts);
  const listedAs = { startId, bindingId: 'operator-start' };
  expect(await ids()).toEqual([[{ ...listedAs, status: 'pending' }]]);

  await fixture.cli(route.hold, ['hold', 'withdraw', '--install']);
  await fixture.settle();
  expect(fixture.rows('SELECT id, status FROM remote_agent_workflow_runs')).toEqual([
    { id: startId, status: 'completed' },
  ]);
  expect(await read(route.start, 'start', 'inspect', startId)).toMatchObject({
    startId,
    start: { status: 'admitted', runId: startId },
    run: { id: startId, status: 'completed' },
  });
  expect(await ids()).toEqual([[{ ...listedAs, status: 'admitted' }]]);
});
