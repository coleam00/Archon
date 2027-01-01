// @archon-test-isolated
/**
 * A run on an item reads what an earlier run on that item returned, through a declared
 * `result_of` input, and a script reads another run's result by id.
 * Real SQLite, every command in this process through its CLI route.
 */
import { expect, test } from 'bun:test';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { trackTempRoots } from '@archon/paths/test-utils';
import { readSubrunMetadata } from '@archon/workflows/schemas/run-metadata';
import { runAttention } from '@archon/workflows/schemas/run-attention';
import { loadWorkflowCommands } from '../routes/workflow';
import { runResumeOwner } from '../routes/workflow-run';
import { type CliRoute, route } from '../test-support/cli-route';
import {
  detail,
  itemRuns,
  makeFixture,
  reader,
  run,
  STAGE_A,
  terminalRecordOf,
} from '../test-support/item-results-fixture';
import { readArchonDb } from '../test-support/archon-db';

const track = trackTempRoots();

// The detached owner a resume hands its run to, as the CLI's dispatch routes it.
const resumeOwner: CliRoute = async ctx => await runResumeOwner(await loadWorkflowCommands(ctx));

test('a reader gets the latest result of the workflow it names, from the database alone', async () => {
  const fixture = await makeFixture(track, 'latest');
  await fixture.start(run('stage-a', 'tag=r1'));
  await fixture.start(run('stage-b'));
  await fixture.start(run('stage-a', 'tag=r2', 'size=40000'));
  const [, , secondA] = await itemRuns(fixture);
  // The reader has no access to the run's artifacts directory, as on a second host.
  const { artifacts } = terminalRecordOf(fixture, secondA?.id);
  expect(artifacts.root).not.toBeNull();
  rmSync(String(artifacts.root), { recursive: true, force: true });
  expect(existsSync(String(artifacts.root))).toBe(false);

  const output = await fixture.start(run('stage-c'));
  expect(output).toContain(`result of \`stage-a\` run \`${String(secondA?.id)}\``);
  const runs = await itemRuns(fixture);
  expect(runs.map(read => [read.workflow, read.hasResult])).toEqual([
    ['stage-a', true],
    ['stage-b', true],
    ['stage-a', true],
    ['stage-c', true],
  ]);
  const { result } = await detail(fixture, runs[3]?.id);
  expect(result.value).toEqual({ read: { tag: 'r2', pad: 'x'.repeat(40_000) } });
});

test('a run that supersedes a reader keeps its inputs, and reads the item again', async () => {
  const noted = reader('noted', 'stage-a').replace(
    'inputs:',
    'inputs:\n  note: { required: true }\n  past: { history_of: stage-a }'
  );
  const fixture = await makeFixture(track, 'superseded', { 'stage-a': STAGE_A, noted });
  await fixture.start(run('stage-a', 'tag=r1'));
  // Supplied by hand, as a restart supplies every value its run recorded.
  await fixture.start(run('noted', 'note=kept', 'prior="old"', 'past=[]'));
  await fixture.start(run('stage-a', 'tag=r2'));
  const [, first] = await itemRuns(fixture);
  await fixture.start([...run('noted'), '--supersedes', String(first?.id)]);
  const metadata = JSON.parse(fixture.rows().at(-1)?.metadata ?? '{}') as Record<string, unknown>;
  expect(readSubrunMetadata(metadata).inputs).toMatchObject({
    note: 'kept',
    prior: { tag: 'r2', pad: '' },
    past: [{ result: { tag: 'r1' } }, { result: { tag: 'r2' } }],
  });
});

test('a history reader gets every completed run of its workflow since the reset, oldest first', async () => {
  const fixture = await makeFixture(track, 'history');
  await fixture.start(run('stage-a', 'tag=r1'));
  await fixture.start(run('stage-b'));
  await fixture.start(run('stage-a', 'tag=r2'));
  await fixture.start(run('stage-a', 'tag=r3'));
  const [, reset, second, third] = await itemRuns(fixture);

  const output = await fixture.start(run('stage-d'));
  expect(output).toContain(
    `2 completed runs of \`stage-a\` since \`stage-b\` last completed (run \`${String(reset?.id)}\`)`
  );
  const runs = await itemRuns(fixture);
  const { result } = await detail(fixture, runs[4]?.id);
  const { rounds } = result.value as {
    rounds: { run_id: string; completed_at: string; result: unknown; asks: unknown[] }[];
  };
  expect(rounds.map(({ run_id, result, asks }) => ({ run_id, result, asks }))).toEqual([
    { run_id: String(second?.id), result: { tag: 'r2', pad: '' }, asks: [] },
    { run_id: String(third?.id), result: { tag: 'r3', pad: '' }, asks: [] },
  ]);
});

test('a run that failed after its returns node completed has no result for a reader', async () => {
  const fixture = await makeFixture(track, 'failed');
  expect((await fixture.attemptStart(run('fails-late'))).exitCode).not.toBe(0);
  const output = await fixture.start(run('reads-failed'));
  expect(output).toContain('no completed run of `fails-late` on the item');
  const runs = await itemRuns(fixture);
  expect(runs.map(read => [read.workflow, read.status, read.hasResult])).toEqual([
    ['fails-late', 'failed', false],
    ['reads-failed', 'completed', true],
  ]);
  expect((await detail(fixture, runs[1]?.id)).result.value).toEqual({
    read: null,
  });
});

test('a resumed run preserves a result_of input that resolved to null at start (#5939)', async () => {
  const fixture = await makeFixture(track, 'resume-null');
  expect((await fixture.attemptStart(run('fails-late'))).exitCode).not.toBe(0);
  const started = await fixture.attemptStart(run('resumes-null'));
  expect(started.stdout).toContain('needs attention**\n\nplease approve');
  const [, pausedRun] = await itemRuns(fixture);
  expect(pausedRun?.status).toBe('paused');
  const row = fixture.rows().find(candidate => candidate.id === pausedRun?.id);
  const attention = runAttention({
    id: String(row?.id),
    status: 'paused',
    metadata: JSON.parse(row?.metadata ?? '{}') as Record<string, unknown>,
  });
  if (attention?.kind !== 'attention') throw new Error('The run is not at its attention wait');
  await fixture.cli(route.answer, [
    'workflow',
    'answer',
    '--ref',
    attention.ref,
    '--choose',
    'approve',
  ]);
  await fixture.cli(resumeOwner, [
    'workflow',
    'run',
    '--internal-resume-run',
    String(pausedRun?.id),
  ]);
  const runs = await itemRuns(fixture);
  expect(runs.map(read => [read.workflow, read.status, read.hasResult])).toEqual([
    ['fails-late', 'failed', false],
    ['resumes-null', 'completed', true],
  ]);
  expect((await detail(fixture, runs[1]?.id)).result.value).toEqual({
    read: null,
  });
});

test('an unreadable terminal record fails the reader instead of reading as no result', async () => {
  const fixture = await makeFixture(track, 'unreadable');
  await fixture.start(run('stage-a', 'tag=r1'));
  const [written] = fixture.rows();
  fixture.corruptTerminalEvent(String(written?.id), '{not json');
  const failed = await fixture.attemptStart(run('stage-c'));
  expect(failed.exitCode).not.toBe(0);
  expect(`${failed.stdout}${failed.stderr}`).toContain(
    'Unable to read the earlier runs its item inputs name'
  );
  expect(fixture.rows().map(row => row.status)).toEqual(['completed', 'failed']);
});

test('an unreadable terminal record in a history window fails the reader instead of reading as a null result', async () => {
  const fixture = await makeFixture(track, 'unreadable-window');
  await fixture.start(run('stage-a', 'tag=r1'));
  const [written] = fixture.rows();
  fixture.corruptTerminalEvent(String(written?.id), '{not json');
  const failed = await fixture.attemptStart(run('stage-d'));
  expect(failed.exitCode).not.toBe(0);
  expect(`${failed.stdout}${failed.stderr}`).toContain(
    'Unable to read the earlier runs its item inputs name'
  );
  expect(fixture.rows().map(row => row.status)).toEqual(['completed', 'failed']);
});

test('a damaged record of a run that is only ordered does not stop a reader', async () => {
  const fixture = await makeFixture(track, 'damaged-older');
  await fixture.start(run('stage-a', 'tag=r1'));
  await fixture.start(run('stage-b'));
  await fixture.start(run('stage-a', 'tag=r2'));
  const [superseded, reset, latest] = fixture.rows();
  // The superseded round and the reset run are ordered, not read.
  fixture.corruptTerminalEvent(String(superseded?.id), '{not json');
  fixture.corruptTerminalEvent(String(reset?.id), '{not json');

  await fixture.start(run('stage-c'));
  await fixture.start(run('stage-d'));
  const runs = await itemRuns(fixture);
  expect((await detail(fixture, runs[3]?.id)).result.value).toEqual({
    read: { tag: 'r2', pad: '' },
  });
  const { rounds } = (await detail(fixture, runs[4]?.id)).result.value as {
    rounds: { run_id: string }[];
  };
  expect(rounds.map(round => round.run_id)).toEqual([String(latest?.id)]);
});

test('a stage reads the latest result of its own workflow on the item', async () => {
  const fixture = await makeFixture(track, 'again');
  await fixture.start(run('again'));
  await fixture.start(run('again'));
  const runs = await itemRuns(fixture);
  expect((await detail(fixture, runs[0]?.id)).result.value).toEqual({ round: 1 });
  expect((await detail(fixture, runs[1]?.id)).result.value).toEqual({ round: 2 });
});

// Returns a result and ends with the outcome it names.
const GIVE = `name: give
description: Return a judgment and end with it as the outcome.
mutates_checkout: false
returns: { node: decide, outcome: stage }
nodes:
  - id: decide
    bash: |
      echo '{"stage": "built"}'
    output_format:
      type: object
      properties: { stage: { type: string, enum: [built, stop] } }
      required: [stage]
`;

// Completes with no `returns:`, so it has no result.
const QUIET = `name: quiet
description: Work without a result.
mutates_checkout: false
nodes:
  - id: work
    bash: echo done
`;

// Returns what runResult() reads for the run its input names, and for its own active run.
const READ_RESULT = `name: read-result
description: Read another run's result through archon:script.
mutates_checkout: false
inputs:
  run: { required: true }
returns: read
nodes:
  - id: read
    runtime: bun
    script: |
      import { emit, input, runId, runResult } from 'archon:script';
      emit({ read: runResult(input('run')), self: runResult(runId()) });
    output_format: { type: object, properties: { read: {}, self: {} }, required: [read, self] }
`;

// Returns the item of its own run, null on none, and what a refused read throws.
const READ_ITEM = `name: read-item
description: Read this run's item and an unknown run through archon:script.
mutates_checkout: false
returns: read
nodes:
  - id: read
    runtime: bun
    script: |
      import { emit, item, runResult } from 'archon:script';
      let refused;
      try {
        runResult('${crypto.randomUUID()}');
      } catch (error) {
        refused = { exitCode: error.exitCode, unknown: error.message.includes(': unknown_run: ') };
      }
      emit({ item: item()?.item.key ?? null, refused });
    output_format: { type: object, properties: { item: {}, refused: {} }, required: [item, refused] }
`;

test('a script reads its item, null on a run with none, and a refusal by its code', async () => {
  const fixture = await makeFixture(track, 'read-item', { 'read-item': READ_ITEM });
  const read = async (args: string[]) => {
    await fixture.start(args);
    const id = fixture.rows().at(-1)?.id;
    return (await detail(fixture, id)).result.value;
  };
  const refused = { exitCode: 2, unknown: true };
  expect(await read(run('read-item'))).toEqual({ item: 'issue-1', refused });
  const onNone = ['workflow', 'run', '--workflow', 'read-item', '--no-worktree'];
  expect(await read(onNone)).toEqual({ item: null, refused });
});

test("a script reads another run's result and outcome by id, only in its own project", async () => {
  const fixture = await makeFixture(track, 'run-result', {
    give: GIVE,
    quiet: QUIET,
    'read-result': READ_RESULT,
  });
  await fixture.start(run('give'));
  await fixture.start(run('quiet'));
  const [given, quiet] = await itemRuns(fixture);
  const reads = async (id: string | undefined) => {
    await fixture.start(run('read-result', `run=${String(id)}`));
    const reader = (await itemRuns(fixture)).at(-1);
    const value = (await detail(fixture, reader?.id)).result.value;
    return value as { read: Record<string, unknown>; self: Record<string, unknown> };
  };
  const read = async (id: string | undefined) => (await reads(id)).read;

  const ofGiven = await reads(given?.id);
  // The host reads the script's own run while it is active: running, with no result.
  expect(ofGiven.self).toMatchObject({
    status: 'running',
    outcome: null,
    result: { kind: 'none' },
  });
  expect(ofGiven.read).toMatchObject({
    id: given?.id,
    workflow: 'give',
    status: 'completed',
    outcome: 'built',
    result: { kind: 'result', value: { stage: 'built' } },
  });
  expect(await read(quiet?.id)).toMatchObject({ status: 'completed', result: { kind: 'none' } });

  // A run of another registered project is refused, even read from that project's directory,
  // and nothing about it is printed.
  const other = join(fixture.projectRoot, '..', 'other');
  mkdirSync(join(other, '.archon', 'workflows'), { recursive: true });
  writeFileSync(join(other, '.archon', 'workflows', 'quiet.yaml'), QUIET);
  expect(Bun.spawnSync(['git', 'init', '-q'], { cwd: other }).exitCode).toBe(0);
  await fixture.register(other, 'other');
  const elsewhere = await fixture.attemptStart(
    ['workflow', 'run', '--workflow', 'quiet', '--no-worktree'],
    'other',
    other
  );
  expect(elsewhere.exitCode).toBe(0);
  const otherRun = fixture.rows().at(-1);
  // The refusals are read by a spawned CLI: their exit status and JSON on stdout, and the
  // selected project the CLI takes from its own argv, are the process boundary.
  const refused = await fixture.spawnCli(
    ['workflow', 'result', String(otherRun?.id), '--project-of', String(given?.id), '--json'],
    other
  );
  expect(refused.exitCode).toBe(2);
  expect(JSON.parse(refused.stdout)).toEqual({
    ok: false,
    runId: otherRun?.id,
    refusal: {
      code: 'other_project',
      message: `${String(otherRun?.id)}: the run is not in the project of the run --project-of names`,
    },
  });

  // Either id may name no run, and the run --project-of names may be in no project.
  const result = (id: string | undefined, of: string | undefined) =>
    fixture.attempt(route.result, [
      ...['workflow', 'result', String(id), '--project-of', String(of), '--json'],
    ]);
  const unknown = crypto.randomUUID();
  for (const [id, of] of [
    [unknown, given?.id],
    [given?.id, unknown],
  ]) {
    const answer = await result(id, of);
    expect(answer.exitCode).toBe(2);
    expect(JSON.parse(answer.stdout)).toEqual({
      ok: false,
      runId: id,
      refusal: { code: 'unknown_run', message: `${unknown}: no run has this id` },
    });
  }

  // A selected chat project holds the read, as it holds `workflow artifacts`: another project's
  // run is refused even when `--project-of` names a run of that same project.
  const ownProject = readArchonDb(
    fixture.home,
    database =>
      database
        .query<{ codebase_id: string }, [string]>(
          'SELECT codebase_id FROM remote_agent_workflow_runs WHERE id = ?'
        )
        .get(String(given?.id))?.codebase_id
  );
  const selected = await fixture.spawnCli([
    ...['workflow', 'result', String(otherRun?.id), '--project-of', String(otherRun?.id)],
    ...['--chat-project-id', String(ownProject), '--json'],
  ]);
  expect(selected.exitCode).toBe(1);
  expect(JSON.parse(selected.stdout)).toMatchObject({ ok: false, error: expect.any(String) });
  expect(selected.stdout).not.toContain('"kind"');

  // A terminal record that does not read fails the read instead of reading as no result.
  fixture.corruptTerminalEvent(String(given?.id), '{not json');
  const damaged = await fixture.attempt(route.result, [
    'workflow',
    'result',
    String(given?.id),
    '--project-of',
    String(quiet?.id),
    '--json',
  ]);
  expect(damaged.exitCode).not.toBe(0);
  expect(damaged.stdout).not.toContain('"kind"');
});
