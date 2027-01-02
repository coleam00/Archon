// @archon-test-isolated
/**
 * A hand run's end starts the stage a run-ended binding names, one a pack declares too, and
 * what its end cannot start is shown where the operator looks: real SQLite, every command and every start it
 * hands off run in this process.
 */
import { describe, expect, test } from 'bun:test';
import { copyFileSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { trackTempRoots } from '@archon/paths/test-utils';
import { itemReadSchema } from '@archon/workflows/item-read';
import { packGraphSchema } from '@archon/workflows/pack-graph';
import { OPERATOR_START_SOURCE_ACTOR } from '@archon/workflows/schemas/resource-start';
import { route } from '../test-support/cli-route';
import { failNextHandOff, queuedStarts } from '../test-support/in-process-executor';
import {
  completedRuns,
  HOST,
  makeFixture,
  RUN_ENDED,
  type RunRow,
  RUNS_SQL,
  runOn,
  STAGE_A,
  STAGE_B,
  PROJECT,
} from '../test-support/run-ended-fixture';
import { writeArchonDb } from '../test-support/archon-db';

const track = trackTempRoots();

describe('the end of a hand run', () => {
  test('a hand run starts the stage its end caused on the binding host, with no other command', async () => {
    const fixture = await makeFixture(track, 'hand');
    fixture.bind('build-after-plan', RUN_ENDED);
    await fixture.cli(route.run, runOn('stage-a', 'issue-1'));
    // The hand start handed A alone to an executor.
    expect(queuedStarts()).toHaveLength(1);
    await fixture.settle();
    expect(completedRuns(fixture, 2).map(run => run.workflow_name)).toEqual(['stage-a', 'stage-b']);
    // A's end handed B to an executor of the binding's host.
    expect(
      fixture.rows<{ host_id: string }>(
        "SELECT host_id FROM remote_agent_start_receipt_bindings WHERE binding_id = 'build-after-plan'"
      )
    ).toEqual([{ host_id: HOST }]);
  });

  test('the end of a step that starts only an observing stage stops its item; one that starts a step does not', async () => {
    const fixture = await makeFixture(track, 'observer-only');
    writeFileSync(
      join(fixture.projectRoot, '.archon', 'workflows', 'shadow-b.yaml'),
      STAGE_B.replace('name: stage-b', 'name: shadow-b\nobserves: true')
    );
    fixture.bind('shadow-after-plan', RUN_ENDED, { workflowName: 'shadow-b' });
    const stopped = async () =>
      (
        JSON.parse(await fixture.cli(route.attention, ['workflow', 'attention', '--json'])) as {
          items: { kind: string; item?: { key: string }; stoppedIn?: { workflow: string } }[];
        }
      ).items
        .filter(item => item.kind === 'stopped')
        .map(item => [item.item?.key ?? '', item.stoppedIn?.workflow ?? ''])
        // Attention orders ties by ref, which holds a random run id; the item key does not.
        .sort(([a], [b]) => a.localeCompare(b));
    const runA = async (issue: string) => {
      await fixture.cli(route.run, runOn('stage-a', issue, 'p1', issue));
      await fixture.settle();
    };

    await runA('issue-1');
    completedRuns(fixture, 2);
    expect(await stopped()).toEqual([['issue-1', 'stage-a']]);

    // Bound to a step instead, the started stage moves the item on. That stage declares no
    // outcome and starts nothing, so it stops the item in its turn.
    fixture.bind('shadow-after-plan', RUN_ENDED);
    await runA('issue-2');
    completedRuns(fixture, 4);
    expect(await stopped()).toEqual([
      ['issue-1', 'stage-a'],
      ['issue-2', 'stage-b'],
    ]);
  });

  test('a pack declares it, `pack bindings` writes it inactive, and once copied into the triggers directory the end of a run starts it', async () => {
    const fixture = await makeFixture(track, 'pack');
    const pack = join(fixture.projectRoot, '.archon', 'workflows', 'chain');
    for (const [name, body] of [
      ['chain-plan', STAGE_A.replace('name: stage-a', 'name: chain-plan')],
      ['chain-build', STAGE_B.replace('name: stage-b', 'name: chain-build')],
    ] as const) {
      mkdirSync(join(pack, name), { recursive: true });
      writeFileSync(join(pack, name, `${name}.yaml`), body);
    }
    mkdirSync(join(pack, '.pack'), { recursive: true });
    writeFileSync(
      join(pack, '.pack', 'pack.yaml'),
      `inputs:
  greeting: { default: hi, description: How the pack greets. }
  farewell: { default: bye }
bindings:
  build:
    workflow: chain-build
    resource: build
    overlap: queue
    isolation: { kind: in-place }
    run_ended: { workflow: chain-plan, outcome: planned }
    inputs:
      plan: { result: /plan }
      issue: { input: issue }
`
    );
    const { runAsUserId } = JSON.parse(await fixture.cli(route.trigger, ['trigger', 'whoami'])) as {
      runAsUserId: string;
    };
    await fixture.cli(route.pack, [
      ...['pack', 'bindings', 'chain', '--repo', 'github.com/acme/widgets'],
      ...['--host', HOST, '--run-as', runAsUserId, '--cwd', fixture.projectRoot],
      ...['--out', join(fixture.root, 'bindings'), '--json'],
    ]);
    const written = JSON.parse(await fixture.cli(route.trigger, ['trigger', 'check'])) as {
      runEnded: unknown[];
    };
    expect(written.runEnded).toEqual([]);
    const graph = async () =>
      packGraphSchema.parse(
        JSON.parse(await fixture.cli(route.pack, ['pack', 'graph', 'chain', '--json']))
      );
    // The project sets one of the pack's two settings.
    mkdirSync(join(fixture.projectRoot, '.archon', 'packs'), { recursive: true });
    writeFileSync(
      join(fixture.projectRoot, '.archon', 'packs', 'chain.yaml'),
      'settings:\n  greeting: hello\n'
    );
    // A worktree run's settings are read from the base branch, which needs a commit.
    for (const args of [
      ['add', '-A'],
      ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'pack'],
    ])
      expect(Bun.spawnSync(['git', ...args], { cwd: fixture.projectRoot }).exitCode).toBe(0);
    const declared = await graph();
    expect(declared.stages.map(stage => stage.name).sort()).toEqual(['chain-build', 'chain-plan']);
    expect(
      declared.settings.map(({ name, default: fallback, value }) => [name, fallback, value])
    ).toEqual([
      ['greeting', 'hi', 'hello'],
      ['farewell', 'bye', null],
    ]);
    expect(declared.settingsFile).toEqual({
      path: '.archon/packs/chain.yaml',
      read: true,
      problems: [],
    });
    expect(declared.arrows).toEqual([
      {
        from: { stage: 'chain-plan', outcome: 'planned' },
        to: 'chain-build',
        linked: null,
        active: false,
        declared: { binding: 'build', problems: [] },
        installed: null,
      },
    ]);
    mkdirSync(join(fixture.archonHome, 'triggers'), { recursive: true });
    for (const file of readdirSync(join(fixture.root, 'bindings')))
      copyFileSync(
        join(fixture.root, 'bindings', file),
        join(fixture.archonHome, 'triggers', file)
      );
    const listed = JSON.parse(await fixture.cli(route.trigger, ['trigger', 'check'])) as {
      runEnded: { workflowName: string; problems: string[] }[];
    };
    expect(listed.runEnded).toMatchObject([{ workflowName: 'chain-build', problems: [] }]);
    // The registered binding's resource is listed with the stage it starts; nothing has
    // started on it, so `capacity list` knows no slot for it yet.
    const capacity = async () =>
      JSON.parse(await fixture.cli(route.capacity, ['capacity', 'list', '--json'])) as {
        resources: {
          resource: string;
          limit: number;
          source: string;
          holders: unknown[];
          waiters: unknown[];
          items: unknown;
          queued: unknown[];
        }[];
      };
    const [resource] = (await graph()).capacity;
    expect(resource?.stages).toEqual(['chain-build']);
    expect((await capacity()).resources).toEqual([]);
    const [arrow] = (await graph()).arrows;
    expect(arrow).toMatchObject({ active: true, declared: { binding: 'build', problems: [] } });
    if (!arrow?.active) throw new Error('the copied file did not activate the arrow');
    const arrowId = arrow.installed.sourceInstanceId;

    await fixture.cli(route.run, runOn('chain-plan', 'issue-1'));
    await fixture.settle();
    const runs = completedRuns(fixture, 2);
    expect(runs.map(run => run.workflow_name)).toEqual(['chain-plan', 'chain-build']);
    expect(JSON.parse(runs[1]?.metadata ?? '{}')).toMatchObject({
      inputs: { plan: 'planned: p1', issue: 'i1' },
    });
    const read = itemReadSchema.parse(
      JSON.parse(
        await fixture.cli(route.item, [
          'item',
          'get',
          '--project',
          PROJECT,
          '--item',
          'issue-1',
          '--json',
        ])
      )
    );
    // The item's path: the build was started by the plan's end, through the graph's arrow.
    expect(read.runs[1]?.cause).toEqual({
      kind: 'run_ended',
      runId: runs[0]?.id,
      sourceInstanceId: arrowId,
    });
    // The build's start recorded its slot's capacity, and the ended run holds it no longer.
    expect((await capacity()).resources).toEqual([
      {
        resource: resource?.resource,
        limit: 1,
        source: 'start',
        holders: [],
        waiters: [],
        items: null,
        queued: [],
      },
    ]);
  });

  test('a hand run starts the stage its end caused even behind a page of older pending work on the host', async () => {
    const fixture = await makeFixture(track, 'backlog');
    fixture.bind('build-after-plan', RUN_ENDED);
    // More older pending bindings on the binding's host than one page of the host-wide
    // list holds; the ending process must still find the start its own end wrote.
    writeArchonDb(fixture.archonHome, database => {
      for (let index = 0; index < 101; index++) {
        const receiptId = crypto.randomUUID();
        database.run(
          "INSERT INTO remote_agent_start_receipts (id, source_instance_id, delivery_id, content_digest, received_at, outcome) VALUES (?, 'backlog', ?, 'digest', '2026-01-01T00:00:00.000Z', 'matched')",
          [receiptId, receiptId]
        );
        database.run(
          "INSERT INTO remote_agent_start_receipt_bindings (receipt_id, binding_id, host_id, preparation_status, created_at) VALUES (?, 'old', ?, 'pending', '2026-01-01 00:00:00')",
          [receiptId, HOST]
        );
      }
    });
    await fixture.cli(route.run, runOn('stage-a', 'issue-1'));
    await fixture.settle();
    expect(completedRuns(fixture, 2).map(run => run.workflow_name)).toEqual(['stage-a', 'stage-b']);
    // The older work is the host's own drain's to prepare, not the ending process's.
    expect(
      fixture.rows<{ count: number }>(
        "SELECT COUNT(*) AS count FROM remote_agent_start_receipt_bindings WHERE binding_id = 'old' AND preparation_status = 'pending'"
      )
    ).toEqual([{ count: 101 }]);
  });

  test('a start admitted by a process that died before spawning it is shown, and runs once by hand', async () => {
    const fixture = await makeFixture(track, 'stranded');
    fixture.bind('build-after-plan', RUN_ENDED);
    // The ending process admits B, then its executor never starts: the state a process
    // killed between admission and spawn leaves.
    await fixture.cli(route.run, runOn('stage-a', 'issue-1'));
    failNextHandOff(new Error('spawn failed'));
    await fixture.settle();
    const stageB = () =>
      fixture.rows<RunRow>(RUNS_SQL).filter(run => run.workflow_name === 'stage-b');
    const [stranded] = stageB();
    expect(stageB().map(run => run.status)).toEqual(['pending']);
    if (!stranded) throw new Error('stage B was not admitted');

    // A drain does not guess that the admitting process is gone, and hands nothing off.
    await fixture.cli(route.trigger, ['trigger', 'drain', '--host', HOST]);
    expect(stageB().map(run => run.status)).toEqual(['pending']);
    expect(queuedStarts()).toEqual([]);

    // Where an operator looks, the start is shown as nobody's, with the command that runs it.
    const waiting = {
      requestId: stranded.id,
      hostId: HOST,
      state: 'unowned' as const,
      executor: null,
    };
    const read = itemReadSchema.parse(
      JSON.parse(
        await fixture.cli(route.item, [
          'item',
          'get',
          '--project',
          PROJECT,
          '--item',
          'issue-1',
          '--json',
        ])
      )
    );
    expect(read.runs.map(run => run.awaitingExecution)).toEqual([null, waiting]);
    // Nothing runs it, so the item needs someone: it stands stopped at that run, and its
    // question is attention's owner_lost entry with the request and host that execute it.
    expect(read.standing).toMatchObject({ state: 'stopped', runId: stranded.id });
    expect(read.questions).toEqual([
      expect.objectContaining({
        kind: 'owner_lost',
        run: expect.objectContaining({ id: stranded.id }),
        start: { requestId: stranded.id, hostId: HOST },
      }),
    ]);
    expect(
      await fixture.cli(route.item, ['item', 'get', '--project', PROJECT, '--item', 'issue-1'])
    ).toContain(`archon start execute ${stranded.id} --host ${HOST}`);
    const listed = JSON.parse(await fixture.cli(route.trigger, ['trigger', 'list'])) as {
      awaitingExecution: unknown[];
    }[];
    expect(listed.flatMap(receipt => receipt.awaitingExecution)).toEqual([waiting]);

    const execute = ['start', 'execute', stranded.id, '--host', HOST];
    await fixture.cli(route.start, execute);
    expect((await fixture.attempt(route.start, execute)).exitCode).not.toBe(0);
    expect(fixture.rows<RunRow>(RUNS_SQL).map(run => [run.workflow_name, run.status])).toEqual([
      ['stage-a', 'completed'],
      ['stage-b', 'completed'],
    ]);
  });

  test('a result pointer that does not resolve is reported on the run that ended and in trigger list', async () => {
    const fixture = await makeFixture(track, 'pointer');
    fixture.bind('build-after-plan', {
      runEnded: {
        ...RUN_ENDED.runEnded,
        inputs: { plan: { result: '/missing' }, issue: { input: 'issue' } },
      },
    });
    await fixture.cli(route.run, runOn('stage-a', 'issue-1'));
    await fixture.settle();
    const [planned] = fixture.rows<RunRow>(RUNS_SQL);
    const ended = await fixture.cli(route.get, ['workflow', 'get', planned?.id ?? '']);
    expect(ended).toContain('/missing');
    expect(ended).toContain('Its next stage was refused:');
    // The hand start's own receipt aside, the end's is the one receipt.
    const [receipt, ...rest] = (
      JSON.parse(await fixture.cli(route.trigger, ['trigger', 'list'])) as {
        sourceInstanceId: string;
        outcome: string;
        reason: string | null;
      }[]
    ).filter(listed => listed.sourceInstanceId !== OPERATOR_START_SOURCE_ACTOR);
    expect(rest).toEqual([]);
    expect(receipt?.outcome).toBe('unmatched');
    expect(receipt?.reason).toContain('/missing');
    expect(queuedStarts()).toEqual([]);
    expect(fixture.rows<RunRow>(RUNS_SQL).map(run => run.workflow_name)).toEqual(['stage-a']);
    // The item read names the binding's own file, its pointer failure and the fix, once: on
    // the stop of the run whose end it was.
    const read = itemReadSchema.parse(
      JSON.parse(
        await fixture.cli(route.item, [
          'item',
          'get',
          '--project',
          PROJECT,
          '--item',
          'issue-1',
          '--json',
        ])
      )
    );
    expect(read.questions.filter(item => item.kind === 'refused_start')).toEqual([]);
    expect(read.questions.find(item => item.kind === 'stopped')).toMatchObject({
      refused: [
        {
          bindingId: 'build-after-plan',
          reason: 'inputs_unmapped',
          binding: {
            file: join(fixture.archonHome, 'triggers', 'build-after-plan.json'),
            reason: expect.stringContaining('/missing'),
            fix: expect.stringContaining('then archon trigger add <copy>'),
          },
        },
      ],
    });
  });

  // The 2026-12-09 incident: a pack dropped the stage its binding starts, beside files that
  // do not read. Each refuses only its own starts, and every surface names the same file,
  // reason and fix.
  test('a binding that names a missing stage refuses only its own start: the stage feeding it runs', async () => {
    const fixture = await makeFixture(track, 'missing');
    fixture.bind('gone-after-plan', RUN_ENDED, { workflowName: 'missing-stage' });
    const triggers = join(fixture.archonHome, 'triggers');
    const gone = join(triggers, 'gone-after-plan.json');
    const broken = join(triggers, 'broken.json');
    writeFileSync(broken, '{ not json');
    // One that cannot even be opened.
    mkdirSync(join(triggers, 'opaque.json'));
    const diagnostic = {
      file: gone,
      reason: "workflow 'missing-stage' is not in this project",
      // The repair first; the removal only as a choice.
      fix: expect.stringMatching(
        /^make workflow 'missing-stage' load .*; when nobody wants this rule any more, archon trigger remove gone-after-plan$/
      ),
    };

    const checked = await fixture.attempt(route.trigger, ['trigger', 'check']);
    expect(checked.exitCode).not.toBe(0);
    const report = JSON.parse(checked.stdout) as {
      runEnded: { file: string; bindingId: string; problems: string[]; fix?: string }[];
      unread: { file: string; fix: string }[];
    };
    expect(report.runEnded).toMatchObject([
      {
        file: gone,
        bindingId: 'gone-after-plan',
        problems: [diagnostic.reason],
        fix: diagnostic.fix,
      },
    ]);
    expect(report.unread.find(file => file.file === broken)).toMatchObject({
      fix: `fix the JSON in ${broken} or delete it`,
    });

    // The run is admitted and completes; its end's start is refused when it is prepared.
    const ended = await fixture.attempt(route.run, runOn('stage-a', 'issue-1', 'p', 'i'));
    expect(ended.exitCode).toBe(0);
    await fixture.settle();
    const runs = fixture.rows<RunRow>(RUNS_SQL);
    expect(runs.map(run => [run.workflow_name, run.status])).toEqual([['stage-a', 'completed']]);

    // Attention and the item read list the stop of the run that caused the refused start, once,
    // with the start's binding file, reason and fix, and the files that did not read.
    const stop = {
      kind: 'stopped',
      stoppedIn: { runId: runs[0]?.id },
      refused: [{ bindingId: 'gone-after-plan', reason: 'workflow_unknown', binding: diagnostic }],
    };
    const attention = JSON.parse(
      await fixture.cli(route.attention, ['workflow', 'attention', '--json'])
    ) as {
      items: { kind: string; handOffIncomplete?: { file: string }[]; refusedStarts?: unknown[] }[];
    };
    expect(attention.items.filter(item => item.kind === 'refused_start')).toEqual([]);
    const stopped = attention.items.find(item => item.kind === 'stopped');
    expect(stopped).toMatchObject(stop);
    // The stop records it in `refused`, so it is not repeated among the item's other refusals.
    expect(stopped?.refusedStarts).toBeUndefined();
    expect(stopped?.handOffIncomplete?.map(file => file.file).sort()).toEqual(
      [broken, join(triggers, 'opaque.json')].sort()
    );
    expect(attention.items.find(item => item.kind === 'unread_trigger_files')).toMatchObject({
      files: expect.arrayContaining([expect.objectContaining({ file: broken })]),
    });
    const read = itemReadSchema.parse(
      JSON.parse(
        await fixture.cli(route.item, [
          'item',
          'get',
          '--project',
          PROJECT,
          '--item',
          'issue-1',
          '--json',
        ])
      )
    );
    expect(read.questions.filter(item => item.kind === 'refused_start')).toEqual([]);
    expect(read.questions.find(item => item.kind === 'stopped')).toMatchObject(stop);

    // The removal the fix offers works past the files beside it that do not read.
    await fixture.cli(route.trigger, ['trigger', 'remove', 'gone-after-plan']);
    expect(readdirSync(triggers).sort()).toEqual(['broken.json', 'opaque.json']);
  });

  // Once the healthy stage moves the item on, the stop of the run is no longer its newest step:
  // the refusal shows on the healthy stage's stop, the item read keeps the incomplete hand-off
  // under the run, and attention names the file.
  test("a broken binding beside a healthy one shows on the healthy stage's stop once it moves the item on", async () => {
    const fixture = await makeFixture(track, 'sibling');
    fixture.bind('build-after-plan', RUN_ENDED);
    fixture.bind('gone-after-plan', RUN_ENDED, { workflowName: 'missing-stage' });
    const broken = join(fixture.archonHome, 'triggers', 'broken.json');
    writeFileSync(broken, '{ not json');
    const unread = [{ file: broken, fix: expect.stringContaining(broken) }];

    await fixture.cli(route.run, runOn('stage-a', 'issue-1', 'p', 'i'));
    await fixture.settle();
    const [planRun, buildRun] = completedRuns(fixture, 2);

    const refused = {
      kind: 'stopped',
      stoppedIn: { runId: buildRun?.id },
      refusedStarts: [
        {
          bindingId: 'gone-after-plan',
          reason: 'workflow_unknown',
          causedBy: { runId: planRun?.id, workflow: 'stage-a' },
        },
      ],
    };
    const attention = JSON.parse(
      await fixture.cli(route.attention, ['workflow', 'attention', '--json'])
    ) as { items: { kind: string }[] };
    expect(attention.items.filter(item => item.kind === 'refused_start')).toEqual([]);
    expect(attention.items.find(item => item.kind === 'stopped')).toMatchObject(refused);
    expect(attention.items.find(item => item.kind === 'unread_trigger_files')).toMatchObject({
      files: unread,
    });
    const read = itemReadSchema.parse(
      JSON.parse(
        await fixture.cli(route.item, [
          'item',
          'get',
          '--project',
          PROJECT,
          '--item',
          'issue-1',
          '--json',
        ])
      )
    );
    expect(read.questions.find(item => item.kind === 'stopped')).toMatchObject(refused);
    expect(read.runs.find(run => run.id === planRun?.id)).toMatchObject({
      handOffIncomplete: unread,
    });
    // The text prints it under the run, in the Runs section, which ends at its first blank line.
    const text = await fixture.cli(route.item, [
      'item',
      'get',
      '--project',
      PROJECT,
      '--item',
      'issue-1',
    ]);
    const runsSection = text.slice(text.indexOf('Runs:\n')).split('\n\n')[0];
    expect(runsSection).toContain(broken);
    expect(runsSection).toContain(`fix the JSON in ${broken} or delete it`);
  });

  // The item's acceptance across projects: with the broken registration installed, a healthy
  // binding in another project is admitted and runs, and only the broken one is refused.
  test('a healthy binding in another project starts while a broken one stays registered', async () => {
    const fixture = await makeFixture(track, 'other-project');
    fixture.bind('gone-after-plan', RUN_ENDED, { workflowName: 'missing-stage' });
    writeFileSync(join(fixture.archonHome, 'triggers', 'broken.json'), '{ not json');
    const other = join(fixture.root, 'other');
    mkdirSync(join(other, '.archon', 'workflows'), { recursive: true });
    writeFileSync(join(other, '.archon', 'workflows', 'stage-a.yaml'), STAGE_A);
    writeFileSync(join(other, '.archon', 'workflows', 'stage-b.yaml'), STAGE_B);
    expect(Bun.spawnSync(['git', 'init', '-q'], { cwd: other }).exitCode).toBe(0);
    fixture.bind('build-in-other', RUN_ENDED, { cwd: other });
    await fixture.register(other);

    await fixture.cli(route.run, [
      ...['workflow', 'run', '--workflow', 'stage-a', '--project', 'other', '--no-worktree'],
      ...['--item', 'issue-1', '--input', 'plan=p1', '--input', 'issue=i1'],
    ]);
    await fixture.settle();
    await fixture.cli(route.run, runOn('stage-a', 'issue-1'));
    await fixture.settle();
    const runs = completedRuns(fixture, 3);
    const projects = fixture.rows<{ workflow: string; cwd: string }>(
      'SELECT r.workflow_name AS workflow, c.default_cwd AS cwd FROM remote_agent_workflow_runs r JOIN remote_agent_codebases c ON c.id = r.codebase_id ORDER BY r.started_at, r.rowid'
    );
    // The other project's end started its stage there; the broken binding started nothing.
    expect(projects).toEqual([
      { workflow: 'stage-a', cwd: other },
      { workflow: 'stage-b', cwd: other },
      { workflow: 'stage-a', cwd: fixture.projectRoot },
    ]);
    const attention = JSON.parse(
      await fixture.cli(route.attention, ['workflow', 'attention', '--json'])
    ) as { items: { kind: string; stoppedIn?: { runId: string } }[] };
    // The broken binding's refusal shows once, on the stop of the run whose end it was.
    expect(attention.items.filter(item => item.kind === 'refused_start')).toEqual([]);
    expect(
      attention.items.find(item => item.kind === 'stopped' && item.stoppedIn?.runId === runs[2]?.id)
    ).toMatchObject({ refused: [{ bindingId: 'gone-after-plan', reason: 'workflow_unknown' }] });
  });

  // A file kept in the triggers directory that is no registration (not `.json`), such as a
  // timer's config, is repaired in place: `trigger remove` would reach the healthy
  // registration of the same binding id instead.
  test('a fired timer config in the triggers directory is not repaired by removing a registration', async () => {
    const fixture = await makeFixture(track, 'config-in-registry');
    const healthy = fixture.fireConfig('one', 'stage-b', 'r', undefined, 'other-host', true);
    const config = join(fixture.archonHome, 'triggers', 'timer.config');
    copyFileSync(fixture.fireConfig('one', 'missing-stage', 'r'), config);
    const fired = await fixture.attempt(route.trigger, [
      ...['trigger', 'fire', '--binding', config, '--item', 'issue-9'],
    ]);
    expect(fired.exitCode).not.toBe(0);

    const attention = JSON.parse(
      await fixture.cli(route.attention, ['workflow', 'attention', '--json'])
    ) as { items: { kind: string; start?: { binding?: { file: string; fix: string } } }[] };
    const binding = attention.items.find(item => item.kind === 'refused_start')?.start?.binding;
    expect(binding).toMatchObject({
      file: config,
      fix: expect.stringContaining(`name another workflow in ${config}`),
    });
    expect(binding?.fix).not.toContain('trigger remove');
    expect(readdirSync(join(fixture.archonHome, 'triggers')).sort()).toEqual([
      'one.json',
      'timer.config',
    ]);
    expect(healthy).toBe(join(fixture.archonHome, 'triggers', 'one.json'));
  });

  // A start fired from a file outside the triggers directory reports that file: the fire
  // hands it to its own preparation. Its fix repairs that file and leaves the registration
  // of the same binding id alone.
  test('a fired file outside the registry that names a missing stage is reported with its own fix', async () => {
    const fixture = await makeFixture(track, 'external-fire');
    const healthy = fixture.fireConfig('one', 'stage-b', 'r', undefined, 'other-host', true);
    const external = fixture.fireConfig('one', 'missing-stage', 'r');
    const fired = await fixture.attempt(route.trigger, [
      ...['trigger', 'fire', '--binding', external, '--item', 'issue-9'],
    ]);
    expect(fired.exitCode).not.toBe(0);
    expect(fired.stderr).toContain("workflow 'missing-stage' is not in this project");

    const attention = JSON.parse(
      await fixture.cli(route.attention, ['workflow', 'attention', '--json'])
    ) as { items: { kind: string; start?: Record<string, unknown> }[] };
    const refused = attention.items.find(item => item.kind === 'refused_start');
    const fix = expect.stringMatching(/^make workflow 'missing-stage' load .* in \S+one\.json$/);
    expect(refused?.start).toMatchObject({
      bindingId: 'one',
      reason: 'workflow_unknown',
      binding: { file: external, reason: expect.stringContaining('missing-stage'), fix },
    });
    expect(String(refused?.start?.binding && JSON.stringify(refused.start.binding))).not.toContain(
      'trigger remove'
    );
    expect(healthy).toBe(join(fixture.archonHome, 'triggers', 'one.json'));
    expect(readdirSync(join(fixture.archonHome, 'triggers'))).toEqual(['one.json']);
  });

  // The fire stores its file with the receipt, so a start the fire leaves pending (here under
  // an install hold) and another command drains still names it. A replayed delivery fired from
  // another file names the file of its first fire, and no receipt names another's file.
  test('a fired start another command drains names its own file, also on a replay', async () => {
    const fixture = await makeFixture(track, 'fired-drained-later');
    const outside = join(fixture.root, 'my bindings');
    mkdirSync(outside);
    const place = (from: string, name: string): string => {
      const path = join(outside, name);
      copyFileSync(from, path);
      return path;
    };
    const first = place(fixture.fireConfig('one', 'missing-stage', 'r'), 'one.json');
    const replayed = place(first, 'one copy.json');
    const second = place(fixture.fireConfig('two', 'missing-stage', 'r'), 'two.json');
    await fixture.cli(route.hold, ['hold', 'set', '--install']);
    const fire = (file: string, ...more: string[]) =>
      fixture.cli(route.trigger, ['trigger', 'fire', '--binding', file, ...more]);
    for (const file of [first, replayed])
      await fire(file, '--delivery-id', 'd', '--item', 'issue-1');
    await fire(second, '--item', 'issue-2');
    expect(
      fixture.rows<{ preparation_status: string }>(
        'SELECT preparation_status FROM remote_agent_start_receipt_bindings'
      )
    ).toEqual([{ preparation_status: 'pending' }, { preparation_status: 'pending' }]);

    await fixture.cli(route.hold, ['hold', 'withdraw', '--install']);
    const drained = await fixture.attempt(route.trigger, ['trigger', 'drain', '--host', HOST]);
    expect(drained.stderr).toContain("workflow 'missing-stage' is not in this project");
    const attention = JSON.parse(
      await fixture.cli(route.attention, ['workflow', 'attention', '--json'])
    ) as { items: { kind: string; start?: { bindingId: string; binding?: unknown } }[] };
    const refused = attention.items
      .filter(item => item.kind === 'refused_start')
      .map(item => item.start)
      .sort((a, b) => (a?.bindingId ?? '').localeCompare(b?.bindingId ?? ''));
    const report = (file: string) => ({
      file,
      reason: expect.stringContaining('missing-stage'),
      fix: expect.stringContaining(`name another workflow in ${file}`),
    });
    expect(refused).toMatchObject([
      { bindingId: 'one', binding: report(first) },
      { bindingId: 'two', binding: report(second) },
    ]);
    expect(JSON.stringify(refused)).not.toContain('one copy');
  });
});
