// @archon-test-isolated
/**
 * A `--branch` start that would reuse a worktree an ended run's open ask has promised to
 * the stage its answer starts. Real git and SQLite; every command runs in this process.
 */
import { describe, expect, test } from 'bun:test';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { currentProcessOwner } from '@archon/paths/process-owner';
import { trackTempRoots } from '@archon/paths/test-utils';
import {
  type Fixture,
  answerTheAsk,
  makeFixture,
  metadata,
  runs,
  settledRuns,
} from '../test-support/checkout-handoff-fixture';
import { route } from '../test-support/cli-route';
import { writeArchonDb } from '../test-support/archon-db';

const track = trackTempRoots();

const FAILS = `name: fails
description: Fails on its branch.
nodes:
  - id: fail
    bash: exit 1
`;

/** A binding that starts `build` on the branch `ask-build`'s asks promise to `carry-on`. */
function bindBuildToBranch(fixture: Fixture): string {
  const triggers = join(fixture.home, 'triggers');
  const { on: _asksSettled, ...sample } = JSON.parse(
    readFileSync(join(triggers, 'carry-on-after-asks.json'), 'utf8')
  ) as { on: unknown; binding: Record<string, unknown> & { launch: Record<string, unknown> } };
  const bindingFile = join(triggers, 'build-on-promised.json');
  writeFileSync(
    bindingFile,
    JSON.stringify({
      ...sample,
      sourceInstanceId: 'build-on-promised',
      binding: {
        ...sample.binding,
        bindingId: 'build-on-promised',
        resource: 'build',
        launch: {
          ...sample.binding.launch,
          workflowName: 'build',
          isolation: { kind: 'worktree', branch: 'promised' },
        },
      },
    })
  );
  return bindingFile;
}

/** Fill the `build` slot from this process; the returned function frees it. */
function fillBuildSlot(fixture: Fixture): () => void {
  const write = (sql: string, ...params: (string | number)[]) => {
    writeArchonDb(fixture.home, database => database.run(sql, params));
  };
  write("INSERT INTO remote_agent_resource_slots (resource_key, capacity) VALUES ('build', 1)");
  const { host, pid, instance } = currentProcessOwner;
  write(
    `INSERT INTO remote_agent_resource_slot_holders
       (resource_key, holder_kind, holder_id, owner_host, owner_pid, owner_instance)
     VALUES ('build', 'attempt', 'test', ?, ?, ?)`,
    host,
    pid,
    instance
  );
  return () => write("DELETE FROM remote_agent_resource_slot_holders WHERE holder_id = 'test'");
}

describe('a --branch start on a promised worktree', () => {
  for (const failedFirst of [false, true]) {
    test(`refuses before it creates a run${failedFirst ? ', even when a failed run also holds the worktree,' : ''} and the answer still hands the worktree on`, async () => {
      const fixture = await makeFixture(track, 'branch-promised', `printf '{"outcome": "pass"}'`);
      fixture.bindAsks('carry-on-after-asks', 'ask-build', 'carry-on');
      if (failedFirst) {
        // A failed run on the branch holds the worktree before the asking run reuses it.
        writeFileSync(join(fixture.repo, '.archon', 'workflows', 'fails.yaml'), FAILS);
        fixture.git('add', '.');
        fixture.git('commit', '-qm', 'fails');
        fixture.git('push', '-q', 'origin', 'main');
        await fixture.run('fails', '--branch', 'promised');
        await fixture.settle();
        expect(runs(fixture).map(run => run.status)).toEqual(['failed']);
      }
      const asked = await fixture.run('ask-build', '--item', 'issue-1', '--branch', 'promised');
      if (asked.exitCode !== 0) throw new Error(asked.stderr || asked.stdout);
      const asking = (await settledRuns(fixture, failedFirst ? 2 : 1)).at(-1);
      expect(metadata(asking).asks_checkout).toMatchObject({ worktree: asking?.working_path });
      const before = runs(fixture).length;

      const reuse = await fixture.run('build', '--branch', 'promised');
      await fixture.settle();
      expect(reuse.exitCode).not.toBe(0);
      // The refusal names the run whose asks hold the worktree.
      expect(reuse.stderr + reuse.stdout).toContain(`run ${asking?.id.slice(0, 8)}`);
      expect(runs(fixture)).toHaveLength(before);

      await answerTheAsk(fixture);
      await fixture.settle();
      expect(
        runs(fixture)
          .filter(run => run.workflow_name !== 'fails')
          .map(run => [run.workflow_name, run.status])
      ).toEqual([
        ['ask-build', 'completed'],
        ['carry-on', 'completed'],
      ]);
    });
  }

  test('a trigger start naming the promised branch refuses before it records a run, and the answer still hands the worktree on', async () => {
    const fixture = await makeFixture(track, 'trigger-promised', `printf '{"outcome": "pass"}'`);
    fixture.bindAsks('carry-on-after-asks', 'ask-build', 'carry-on');
    const asked = await fixture.run('ask-build', '--item', 'issue-1', '--branch', 'promised');
    if (asked.exitCode !== 0) throw new Error(asked.stderr || asked.stdout);
    const [asking] = await settledRuns(fixture, 1);
    const bindingFile = bindBuildToBranch(fixture);

    const fired = await fixture.cli(route.trigger, ['trigger', 'fire', '--binding', bindingFile]);
    await fixture.settle();
    expect(fired.stderr + fired.stdout).toContain(`run ${asking?.id.slice(0, 8)}`);
    expect(runs(fixture).map(run => run.workflow_name)).toEqual(['ask-build']);

    await answerTheAsk(fixture);
    await fixture.settle();
    const [, carried] = runs(fixture);
    expect([carried?.workflow_name, carried?.status]).toEqual(['carry-on', 'completed']);
    // The bound stage works on the asking run's checkout.
    expect(carried?.working_path).toBe(asking?.working_path);
  });

  test('a queued trigger start whose branch is promised while it waits is refused when its turn comes', async () => {
    const fixture = await makeFixture(track, 'queued-promised', `printf '{"outcome": "pass"}'`);
    fixture.bindAsks('carry-on-after-asks', 'ask-build', 'carry-on');
    const freeSlot = fillBuildSlot(fixture);
    await fixture.cli(route.trigger, [
      ...['trigger', 'fire', '--binding', bindBuildToBranch(fixture), '--item', 'issue-2'],
    ]);
    const requests = () =>
      fixture
        .rows<{ status: string }>(
          "SELECT status FROM remote_agent_resource_start_requests WHERE resource_key = 'build'"
        )
        .map(request => request.status);
    expect(requests()).toEqual(['queued']);
    const asked = await fixture.run('ask-build', '--item', 'issue-1', '--branch', 'promised');
    if (asked.exitCode !== 0) throw new Error(asked.stderr || asked.stdout);
    const [asking] = await settledRuns(fixture, 1);

    freeSlot();
    await fixture.cli(route.wake, ['workflow', 'wake']);
    await fixture.settle();
    expect(runs(fixture).map(run => run.workflow_name)).toEqual(['ask-build']);
    expect(requests()).toEqual(['withdrawn']);
    const [receipt] = fixture.rows<{ receipt_id: string }>(
      "SELECT receipt_id FROM remote_agent_start_receipt_bindings WHERE binding_id = 'build-on-promised'"
    );
    const inspected = await fixture.cli(route.trigger, [
      ...['trigger', 'inspect', receipt?.receipt_id ?? ''],
    ]);
    const checkoutHeld = { runId: asking?.id, waitingFor: 'asks', itemKey: 'issue-1' };
    const advice = /answer or withdraw them; archon workflow runs --item issue-1/;
    expect(JSON.parse(inspected.stdout)).toMatchObject({
      bindings: [
        {
          status: 'rejected',
          run: null,
          refusal: { reason: 'checkout_refused', checkoutHeld },
          refusedBecause: expect.stringMatching(advice),
        },
      ],
    });
    // So does the id the start was queued under, though its request reads `withdrawn`.
    const [queuedAs] = fixture.rows<{ id: string }>(
      "SELECT id FROM remote_agent_resource_start_requests WHERE resource_key = 'build'"
    );
    const oldId = queuedAs?.id ?? '';
    const got = await fixture.cli(route.get, ['workflow', 'get', oldId, '--json']);
    expect(got.exitCode).toBe(1);
    const answer = JSON.parse(got.stdout) as { message: string };
    expect(answer).toMatchObject({
      error: 'not_found',
      start: { status: 'refused', receiptId: receipt?.receipt_id },
    });
    expect(answer.message).toStartWith('The start was refused: ');
    expect(answer.message).toContain(`run ${asking?.id.slice(0, 8)}`);
    const request = await fixture.cli(route.trigger, ['trigger', 'inspect', oldId]);
    expect(JSON.parse(request.stdout)).toMatchObject({
      status: 'withdrawn',
      receiptId: receipt?.receipt_id,
      bindingId: 'build-on-promised',
      sentBack: true,
      start: { status: 'refused', refused: { refusal: { checkoutHeld } } },
    });
    const attention = await fixture.cli(route.attention, ['workflow', 'attention', '--json']);
    expect(JSON.parse(attention.stdout).items).toContainEqual(
      expect.objectContaining({
        kind: 'refused_start',
        start: expect.objectContaining({ itemKey: 'issue-2', checkoutHeld }),
      })
    );
    const listed = await fixture.cli(route.attention, ['workflow', 'attention']);
    expect(listed.stdout).toMatch(advice);

    // The start the worktree was promised to gets it.
    await answerTheAsk(fixture);
    await fixture.settle();
    expect(runs(fixture).map(run => [run.workflow_name, run.status, run.working_path])).toEqual([
      ['ask-build', 'completed', asking?.working_path],
      ['carry-on', 'completed', asking?.working_path],
    ]);
  });
});
