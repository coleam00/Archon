// @archon-test-isolated
/**
 * `archon start retry` on starts a fire or a run's failure made, refused before launch:
 * refused again with the current reason while it holds, started from the recorded start once
 * it is fixed, and never past the binding's limit. Real SQLite; every command and every start
 * it hands off run in this process.
 */
import { describe, expect, test } from 'bun:test';
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { trackTempRoots } from '@archon/paths/test-utils';
import { readSubrunMetadata } from '@archon/workflows/schemas/run-metadata';
import { route } from '../test-support/cli-route';
import { queuedStarts } from '../test-support/in-process-executor';
import {
  makeFixture,
  noProviderFixture,
  type RunRow,
  RUNS_SQL,
  runOn,
  STAGE_A,
  STAGE_B,
} from '../test-support/run-ended-fixture';
import { startIdOf } from '../test-support/start-id';

const track = trackTempRoots();

describe('a fire refused before launch, retried', () => {
  test('is refused again while no provider is set, then starts with its recorded inputs', async () => {
    const { fixture, cli, attempt, attention } = await noProviderFixture(track, 'fire-retry');
    const config = fixture.fireConfig(
      'judge-by-hand',
      'stage-ai',
      'stage-ai',
      undefined,
      undefined,
      true
    );
    // One start per item: the retry must stay under it.
    const file = JSON.parse(readFileSync(config, 'utf8')) as { binding: Record<string, unknown> };
    file.binding.limit = { name: 'judge-rounds', starts: 1 };
    writeFileSync(config, JSON.stringify(file));
    const fire = () =>
      attempt(route.trigger, [
        ...['trigger', 'fire', '--binding', config, '--item', 'issue-9'],
        ...['--input', 'plan=p9', '--input', 'issue=i9'],
      ]);
    const firing = await fire();
    const receipts = () =>
      fixture.rows<{ id: string; retries: string | null; status: string; refusal: string | null }>(
        `SELECT r.id, r.retries_receipt_id AS retries, b.preparation_status AS status, b.refusal
           FROM remote_agent_start_receipts r
           JOIN remote_agent_start_receipt_bindings b ON b.receipt_id = r.id ORDER BY r.rowid`
      );
    const [fired] = receipts();
    expect(fired).toMatchObject({ retries: null, status: 'rejected' });
    expect(fired?.refusal).toContain('no_default_provider');
    // The fire's own output offers the retry, as attention does.
    expect(firing.stderr).toContain(`archon start retry --start ${startIdOf(fixture, fired?.id)}`);
    // Attention offers the retry: the fire recorded the start it would have made.
    const listed = (await attention()).find(item => item.kind === 'refused_start');
    expect(listed).toMatchObject({ start: { retryable: true } });
    expect(await cli(route.attention, ['workflow', 'attention'])).toContain(
      `archon start retry --start ${startIdOf(fixture, fired?.id)}`
    );

    // Still no provider: refused again with the current reason, on a receipt of its own.
    const again = await attempt(route.retry, ['start', 'retry', '--start', fired?.id ?? '']);
    expect(again.exitCode, again.stderr).toBe(2);
    expect(again.stderr).toContain('The retry was refused again');
    // The recorded refusal and its fix, not only the stage that failed.
    expect(again.stderr).toContain('no default AI provider is set');
    expect(again.stderr).toContain('archon ai default <provider>');
    const second = receipts()[1];
    expect(second).toMatchObject({ retries: fired?.id, status: 'rejected' });
    expect(second?.refusal).toContain('no_default_provider');
    expect(receipts()[0]).toEqual(fired);

    // Fixed: the retry starts the stage with the inputs the fire recorded.
    await cli(route.ai, ['ai', 'default', 'claude']);
    const fixed = await attempt(route.retry, [
      ...['start', 'retry', '--start', second?.id ?? '', '--json'],
    ]);
    expect(fixed.exitCode, fixed.stderr).toBe(0);
    expect(JSON.parse(fixed.stdout)).toMatchObject({
      ok: true,
      retries: second?.id,
      snapshot: true,
      start: { bindings: [{ workflow: 'stage-ai', status: 'complete' }] },
    });
    // Executed as its detached executor would be, with the provider's credential.
    const [queued] = queuedStarts();
    expect(queuedStarts()).toHaveLength(1);
    // Prepared is not run: the result names the run admission made, which has not run yet.
    expect(JSON.parse(fixed.stdout).start.bindings[0].disposition).toEqual({
      status: 'admitted',
      requestId: queued?.requestId,
      runId: queued?.requestId,
    });
    const executed = await attempt(route.start, [
      ...['start', 'execute', queued?.requestId ?? '', '--host', queued?.hostId ?? ''],
    ]);
    expect(executed.exitCode, executed.stderr).toBe(0);
    const [run] = fixture.rows<RunRow>(RUNS_SQL);
    expect(run).toMatchObject({ workflow_name: 'stage-ai', status: 'completed' });
    expect(readSubrunMetadata(JSON.parse(run?.metadata ?? '{}')).inputs).toEqual({
      plan: 'p9',
      issue: 'i9',
    });
    expect(receipts()[2]).toMatchObject({ retries: second?.id, status: 'complete' });

    // A second fire on the item is refused at the limit, and so is its retry: the recorded
    // start keeps the limit, so a retry never starts what the binding may not.
    await fire();
    const atLimit = receipts()[3];
    expect(atLimit?.refusal).toContain('start_limit');
    const limited = await attempt(route.retry, ['start', 'retry', '--start', atLimit?.id ?? '']);
    expect(limited.exitCode, limited.stderr).toBe(2);
    expect(limited.stderr).toContain('it reached its start limit');
    expect(receipts()[4]).toMatchObject({ retries: atLimit?.id, status: 'rejected' });
    expect(fixture.rows<RunRow>(RUNS_SQL)).toHaveLength(1);
  });

  test('for a missing file setting is refused again naming it, then starts once the file exists', async () => {
    const fixture = await makeFixture(track, 'fire-retry-file');
    const pack = join(fixture.projectRoot, '.archon', 'workflows', 'chain');
    mkdirSync(join(pack, 'chain-build'), { recursive: true });
    writeFileSync(
      join(pack, 'chain-build', 'chain-build.yaml'),
      STAGE_B.replace('name: stage-b', 'name: chain-build').replace(
        'echo "building $INPUTS_PLAN"',
        'cat "$INPUTS_POLICY"'
      )
    );
    mkdirSync(join(pack, '.pack'), { recursive: true });
    writeFileSync(join(pack, '.pack', 'pack.yaml'), 'inputs:\n  policy:\n    file: true\n');
    mkdirSync(join(fixture.projectRoot, '.archon', 'packs'), { recursive: true });
    writeFileSync(
      join(fixture.projectRoot, '.archon', 'packs', 'chain.yaml'),
      'settings:\n  policy: docs/policy.md\n'
    );
    const config = fixture.fireConfig('build-by-hand', 'chain-build', 'chain-build');
    await fixture.attempt(route.trigger, [
      ...['trigger', 'fire', '--binding', config, '--item', 'issue-4'],
      ...['--input', 'plan=p4', '--input', 'issue=i4'],
    ]);
    const receipts = () =>
      fixture.rows<{ id: string; retries: string | null; status: string; refusal: string | null }>(
        `SELECT r.id, r.retries_receipt_id AS retries, b.preparation_status AS status, b.refusal
           FROM remote_agent_start_receipts r
           JOIN remote_agent_start_receipt_bindings b ON b.receipt_id = r.id ORDER BY r.rowid`
      );
    const [fired] = receipts();
    expect(fired?.refusal).toContain('file_setting_missing');

    const again = await fixture.attempt(route.retry, [
      ...['start', 'retry', '--start', fired?.id ?? ''],
    ]);
    expect(again.exitCode, again.stderr).toBe(2);
    expect(again.stderr).toContain("'policy'");
    const second = receipts()[1];
    expect(second).toMatchObject({ retries: fired?.id, status: 'rejected' });
    expect(second?.refusal).toContain('file_setting_missing');

    mkdirSync(join(fixture.projectRoot, 'docs'));
    writeFileSync(join(fixture.projectRoot, 'docs', 'policy.md'), 'ask before every merge\n');
    const fixed = await fixture.attempt(route.retry, [
      ...['start', 'retry', '--start', second?.id ?? ''],
    ]);
    expect(fixed.exitCode, fixed.stderr).toBe(0);
    await fixture.settle();
    const [run] = fixture.rows<RunRow>(RUNS_SQL);
    expect(run).toMatchObject({ workflow_name: 'chain-build', status: 'completed' });
    expect(readSubrunMetadata(JSON.parse(run?.metadata ?? '{}')).inputs).toMatchObject({
      plan: 'p4',
      issue: 'i4',
    });
  });

  // The retry carries the file its refused start was fired from, so a retry refused again
  // names that file and its fix, as the first refusal did.
  test('from a file that is not registered is refused again naming the file and its fix', async () => {
    const fixture = await makeFixture(track, 'fired-retry-source');
    const config = fixture.fireConfig('one', 'missing-stage', 'r');
    await fixture.attempt(route.trigger, [
      ...['trigger', 'fire', '--binding', config, '--item', 'issue-1'],
    ]);
    const receipts = () =>
      fixture.rows<{ id: string; retries: string | null; refusal: string | null }>(
        `SELECT r.id, r.retries_receipt_id AS retries, b.refusal
           FROM remote_agent_start_receipts r
           JOIN remote_agent_start_receipt_bindings b ON b.receipt_id = r.id ORDER BY r.rowid`
      );
    const [fired] = receipts();
    const file = realpathSync(config);
    const report = {
      file,
      reason: expect.stringContaining('missing-stage'),
      fix: expect.stringContaining(`name another workflow in ${file}`),
    };
    expect(JSON.parse(fired?.refusal ?? '{}').binding).toMatchObject(report);

    const again = await fixture.attempt(route.retry, [
      ...['start', 'retry', '--start', fired?.id ?? ''],
    ]);
    expect(again.exitCode, again.stderr).toBe(2);
    const second = receipts()[1];
    expect(second?.retries).toBe(fired?.id ?? '');
    expect(JSON.parse(second?.refusal ?? '{}').binding).toMatchObject(report);
    // The operator reads it where they read every refusal.
    const attention = JSON.parse(
      await fixture.cli(route.attention, ['workflow', 'attention', '--json'])
    ) as { items: { kind: string; start?: { receiptId: string; binding?: unknown } }[] };
    expect(
      attention.items.find(
        item => item.kind === 'refused_start' && item.start?.receiptId === second?.id
      )?.start
    ).toMatchObject({ binding: report });
  });
});

describe('a fire that names no item, refused before launch', () => {
  test('shows by itself in attention, and its retry takes its place', async () => {
    const fixture = await makeFixture(track, 'fire-no-item');
    // ask-plan declares returns.asks, so it runs on an item; the fire names none.
    const config = fixture.fireConfig('plan-tick', 'ask-plan', 'ask-plan');
    const fire = () =>
      fixture.attempt(route.trigger, [
        ...['trigger', 'fire', '--binding', config, '--input', 'issue=i1'],
      ]);
    const refusedStarts = async () =>
      (
        JSON.parse(
          await fixture.cli(route.attention, ['workflow', 'attention', '--all', '--json'])
        ) as { items: { kind: string; ref: string; item?: unknown; start?: unknown }[] }
      ).items.filter(item => item.kind === 'refused_start');
    const receipts = () =>
      fixture.rows<{ id: string; refusal: string | null }>(
        `SELECT r.id, b.refusal FROM remote_agent_start_receipts r
           JOIN remote_agent_start_receipt_bindings b ON b.receipt_id = r.id ORDER BY r.rowid`
      );

    // Two fires of the binding, each refused: neither answers the other, so each is an entry.
    await fire();
    await fire();
    const [first, second] = receipts();
    expect(second?.refusal).toContain('item_missing');
    // Both may be refused in one second, which orders them no further.
    const listed = (await refusedStarts()).sort(
      (a, b) => Number(a.ref.includes(second?.id ?? '')) - Number(b.ref.includes(second?.id ?? ''))
    );
    expect(listed).toEqual([
      expect.objectContaining({ ref: `refused:${first?.id ?? ''}:plan-tick` }),
      expect.objectContaining({
        ref: `refused:${second?.id ?? ''}:plan-tick`,
        start: expect.objectContaining({
          bindingId: 'plan-tick',
          workflow: 'ask-plan',
          itemKey: null,
          reason: 'item_missing',
        }),
      }),
    ]);
    expect(listed[1]).not.toHaveProperty('item');
    const text = await fixture.cli(route.attention, ['workflow', 'attention']);
    expect(text).toContain(`archon start inspect ${startIdOf(fixture, second?.id)}`);
    expect(text).toContain('a later start of binding plan-tick does not clear it');

    // Nothing changed, so the retry is refused again, and takes the place of what it retried.
    const again = await fixture.attempt(route.retry, [
      ...['start', 'retry', '--start', second?.id ?? '', '--binding', 'plan-tick'],
    ]);
    expect(again.exitCode, again.stderr).toBe(2);
    const retry = receipts()[2];
    expect((await refusedStarts()).map(item => item.ref).sort()).toEqual(
      [first, retry].map(start => `refused:${start?.id ?? ''}:plan-tick`).sort()
    );
  });

  test("a timer's ticks show as one entry, and an older tick names the one that replaced it", async () => {
    const fixture = await makeFixture(track, 'fire-ticks');
    const config = fixture.fireConfig('plan-tick', 'ask-plan', 'ask-plan');
    // A fire with --config counts as the timer's when the file has a schedule.
    writeFileSync(
      config,
      JSON.stringify({
        ...(JSON.parse(readFileSync(config, 'utf8')) as object),
        schedule: { intervalSeconds: 300, runAtLoad: false },
      })
    );
    for (let tick = 0; tick < 3; tick += 1)
      await fixture.attempt(route.trigger, [
        ...['trigger', 'fire', '--config', config, '--input', 'issue=i1'],
      ]);
    const ids = fixture
      .rows<{ id: string }>('SELECT id FROM remote_agent_start_receipts ORDER BY rowid')
      .map(({ id }) => startIdOf(fixture, id));
    expect(ids).toHaveLength(3);
    const text = await fixture.cli(route.attention, ['workflow', 'attention', '--all']);
    const listed = JSON.parse(
      await fixture.cli(route.attention, ['workflow', 'attention', '--all', '--json'])
    ) as { items: { kind: string; start?: { startId: string } }[] };
    expect(
      listed.items.flatMap(({ kind, start }) => (kind === 'refused_start' ? start?.startId : []))
    ).toEqual([ids[2]]);
    expect(text).toContain("this is binding plan-tick's newest start");
    const inspected = JSON.parse(
      await fixture.cli(route.start, ['start', 'inspect', ids[0] ?? ''])
    ) as { start: unknown };
    expect(inspected.start).toEqual({ status: 'replaced', by: ids[1] });
    const retried = await fixture.attempt(route.retry, ['start', 'retry', '--start', ids[0] ?? '']);
    expect(retried.exitCode).toBe(2);
    expect(retried.stderr).toContain(`later work replaced it: ${ids[1]}`);
  });
});

describe('a trigger whose workflow is gone, removed as its refusal says', () => {
  test('leaves attention by the withdrawal its entry still prints, and its next refusal is listed', async () => {
    const fixture = await makeFixture(track, 'fire-removed');
    const install = () => fixture.fireConfig('nightly', 'gone', 'gone', undefined, undefined, true);
    const fire = (file: string) =>
      fixture.attempt(route.trigger, ['trigger', 'fire', '--binding', file]);
    const attention = () => fixture.cli(route.attention, ['workflow', 'attention', '--all']);
    const receipts = () =>
      fixture.rows<{ id: string }>('SELECT id FROM remote_agent_start_receipts ORDER BY rowid');
    await fire(install());
    const [refused] = receipts();
    expect(await attention()).toMatch(
      /fix: make workflow 'gone' load .*archon trigger remove nightly/
    );

    await fixture.cli(route.trigger, ['trigger', 'remove', 'nightly']);
    const printed = `archon start withdraw --start ${startIdOf(fixture, refused?.id)}`;
    expect(await attention()).toContain(printed);
    await fixture.cli(route.withdraw, printed.split(' ').slice(1));
    expect(await attention()).not.toContain(refused?.id ?? '');
    expect(receipts()).toEqual([refused ?? { id: '' }]);
    expect(fixture.rows<RunRow>(RUNS_SQL)).toEqual([]);

    // Installed and refused again, that refusal is news.
    await fire(install());
    const text = await attention();
    expect(text).toContain(receipts()[1]?.id ?? 'no second receipt');
    expect(text).not.toContain(refused?.id ?? '');
  });
});

describe("a start a run's failure caused, refused before launch, retried", () => {
  test('starts once its cause is fixed, with the inputs its binding mapped', async () => {
    const { fixture, cli, attempt } = await noProviderFixture(track, 'failed-retry');
    writeFileSync(
      join(fixture.projectRoot, '.archon', 'workflows', 'breaks.yaml'),
      STAGE_A.replace('name: stage-a', 'name: breaks').replace(
        /printf '\{"outcome".*\n/,
        'exit 1\n'
      )
    );
    fixture.bind(
      'judge-after-failure',
      {
        runFailed: {
          workflowName: 'breaks',
          inputs: { plan: { input: 'plan' }, issue: { input: 'issue' } },
        },
      },
      { workflowName: 'stage-ai' }
    );
    await cli(route.run, runOn('breaks', 'issue-5', 'p5', 'i5'));
    expect((await fixture.settleOutputs()).map(ran => ran.exitCode)).toEqual([1]);
    const [refused] = fixture.rows<{ id: string; refusal: string | null }>(
      `SELECT r.id, b.refusal FROM remote_agent_start_receipts r
         JOIN remote_agent_start_receipt_bindings b ON b.receipt_id = r.id
         WHERE b.binding_id = 'judge-after-failure'`
    );
    expect(refused?.refusal).toContain('no_default_provider');

    await cli(route.ai, ['ai', 'default', 'claude']);
    const fixed = await attempt(route.retry, ['start', 'retry', '--start', refused?.id ?? '']);
    expect(fixed.exitCode, fixed.stderr).toBe(0);
    const [queued] = queuedStarts();
    const executed = await attempt(route.start, [
      ...['start', 'execute', queued?.requestId ?? '', '--host', queued?.hostId ?? ''],
    ]);
    expect(executed.exitCode, executed.stderr).toBe(0);
    const judged = fixture.rows<RunRow>(RUNS_SQL).find(run => run.workflow_name === 'stage-ai');
    expect(judged?.status).toBe('completed');
    expect(readSubrunMetadata(JSON.parse(judged?.metadata ?? '{}')).inputs).toEqual({
      plan: 'p5',
      issue: 'i5',
    });
  });
});
