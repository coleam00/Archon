// @archon-test-isolated
/**
 * Asks a completed run leaves on its item (`returns: { node, asks }`), against a real SQLite
 * store with every command and every start in this process through its CLI route: the run opens them when it
 * completes, the list and the watch show them with no paused run behind them, and they are
 * answered and withdrawn by ref. One answer is given by a spawned CLI, whose JSON and exit
 * code on a refusal are the process boundary.
 */
import { afterEach, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { closeDatabase } from '@archon/core/db/connection';
import { removeTempTree } from '@archon/paths/test-utils';
import type { AttentionStreamLine } from '@archon/workflows/attention-watch';
import { itemReadSchema } from '@archon/workflows/item-read';
import type { CommandOutput } from '../test-support/command';
import { type CliRoute, route, runRoute } from '../test-support/cli-route';
import { settle } from '../test-support/in-process-executor';
import { createCliWorkflowHost } from '../utils/workflow-host';

const CLI_PATH = resolve(import.meta.dir, '..', 'cli.ts');
const cleanupPaths: string[] = [];

afterEach(async () => {
  for (const path of cleanupPaths.splice(0)) await removeTempTree(path);
});

const ask = (question: string) => ({
  question,
  context: 'The issue can be read two ways.',
  options: [
    { id: 'keep', does: 'Keep the flag.', cost: 'One more flag to maintain.' },
    { id: 'drop', does: 'Drop the flag.', cost: 'Older configs break.' },
  ],
  recommendation: { option: 'keep', why: 'Nothing depends on dropping it.' },
  artifacts: [],
});

/** A workflow whose script returns node leaves two asks. */
function leavesAsks(name: string): string {
  const value = JSON.stringify({ summary: 'planned', asks: [ask('Keep it?'), ask('Rename it?')] });
  return (
    `name: ${name}\ndescription: Leaves two asks.\nmutates_checkout: false\n` +
    'returns: { node: decide, asks: asks }\nnodes:\n' +
    `  - id: decide\n    bash: |\n      echo '${value}'\n` +
    '    output_format:\n      type: object\n' +
    '      properties:\n        summary: { type: string }\n      required: [summary]\n'
  );
}

/** A workflow that declares its options; its returns node writes asks without any. */
function declaresOptions(name: string, recommended: string): string {
  const value = JSON.stringify({
    asks: [
      {
        question: 'Land it?',
        context: 'The review found nothing.',
        recommendation: { option: recommended, why: 'It is done.' },
        artifacts: [],
      },
    ],
  });
  return (
    `name: ${name}\ndescription: Declares its options.\nmutates_checkout: false\n` +
    'returns:\n  node: decide\n  asks: asks\n  options:\n' +
    '    - { id: send-back, does: The builder continues., cost: A round. }\n' +
    '    - { id: take-as-is, does: The change goes on as it is., cost: Nothing more is built. }\n' +
    `nodes:\n  - id: decide\n    bash: |\n      echo '${value}'\n` +
    '    output_format:\n      type: object\n      properties: {}\n'
  );
}

interface Fixture {
  projectRoot: string;
  archonHome: string;
  /** The environment every command runs with: the scratch home, and no caller run identity. */
  env: NodeJS.ProcessEnv;
}

async function makeFixture(): Promise<Fixture> {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'archon-item-asks-')));
  cleanupPaths.push(root);
  const projectRoot = join(root, 'project');
  const workflows = join(projectRoot, '.archon', 'workflows');
  mkdirSync(workflows, { recursive: true });
  writeFileSync(join(workflows, 'leave-asks.yaml'), leavesAsks('leave-asks'));
  writeFileSync(join(workflows, 'declared.yaml'), declaresOptions('declared', 'take-as-is'));
  writeFileSync(join(workflows, 'declared-stray.yaml'), declaresOptions('declared-stray', 'drop'));
  expect(Bun.spawnSync(['git', 'init', '-q'], { cwd: projectRoot }).exitCode).toBe(0);
  const archonHome = join(root, 'home');
  const env = {
    ARCHON_HOME: archonHome,
    DATABASE_URL: '',
    WORKFLOW_ID: '',
    ARCHON_NODE_EXECUTION: '',
  };
  const fixture = { projectRoot, archonHome, env };
  const added = await runCli(fixture, route.run, [
    ...['project', 'add', '--path', projectRoot, '--folder', '--name', 'project'],
  ]);
  expect(added.exitCode, added.stderr).toBe(0);
  return fixture;
}

function runCli(fixture: Fixture, cliRoute: CliRoute, args: string[]): Promise<CommandOutput> {
  return runRoute(fixture.env, fixture.projectRoot, cliRoute, args);
}

/** Spawn the real CLI, for the case whose subject is the process boundary. */
async function spawnCli(fixture: Fixture, args: string[]): Promise<CommandOutput> {
  const child = Bun.spawn([process.execPath, CLI_PATH, ...args], {
    cwd: fixture.projectRoot,
    env: { ...process.env, ...fixture.env },
    stdin: 'ignore',
    stdout: 'pipe',
    stderr: 'pipe',
  });
  const [exitCode, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  return { exitCode, stdout, stderr };
}

type Line = AttentionStreamLine;

/**
 * Watch every project's attention queue in this process through the CLI host's engine, as
 * `workflow attention --watch --all` does. The store reopens the database for each read, so
 * the watch outlives the commands between its reads; the home stays in the environment
 * until `close`.
 */
async function startWatch(fixture: Fixture) {
  const saved = Object.fromEntries(Object.keys(fixture.env).map(key => [key, process.env[key]]));
  Object.assign(process.env, fixture.env);
  const lines: Line[] = [];
  const host = await createCliWorkflowHost();
  const watch = await host.engine.watchAttention(
    line => {
      lines.push(line);
    },
    { scope: { kind: 'all' }, pollIntervalMs: 5 }
  );
  return {
    lines,
    async next(what: string, match: (line: Line) => boolean): Promise<Line> {
      for (const deadline = Date.now() + 10_000; Date.now() < deadline; await Bun.sleep(5)) {
        const found = lines.find(match);
        if (found) return found;
      }
      throw new Error(`no ${what} line: ${JSON.stringify(lines)}`);
    },
    async close(): Promise<void> {
      await watch.close();
      // Its last read may have reopened this home's database, which the next command would use.
      await closeDatabase();
      for (const [key, value] of Object.entries(saved)) {
        if (value === undefined) Reflect.deleteProperty(process.env, key);
        else process.env[key] = value;
      }
    },
  };
}

interface ListedItem {
  kind: string;
  ref: string;
  run?: unknown;
  message: string;
  item?: { key: string };
  askedIn?: { runId: string; workflow: string };
  options: { id: string; does?: string; cost?: string }[];
}

/** Every item attention lists, asks and the items failed runs stopped alike. */
async function listedAll(fixture: Fixture): Promise<ListedItem[]> {
  const { stdout, exitCode, stderr } = await runCli(fixture, route.attention, [
    ...['workflow', 'attention', '--all', '--json'],
  ]);
  if (exitCode !== 0) throw new Error(stderr || stdout);
  return (JSON.parse(stdout) as { items: ListedItem[] }).items;
}

/** The asks attention lists. */
async function listed(fixture: Fixture): Promise<ListedItem[]> {
  return (await listedAll(fixture)).filter(item => item.kind === 'ask');
}

/**
 * Start `workflow` in the project, then run the start in this process. Returns the start's
 * output followed by its executor's, and the executor's exit code; a refused start returns
 * the refusal.
 */
async function run(fixture: Fixture, workflow: string, item?: string): Promise<CommandOutput> {
  // Never follow in process: nothing executes the run until `settle`.
  const started = await runCli(fixture, route.run, [
    ...['workflow', 'run', '--workflow', workflow, '--project', 'project', '--message', 'go'],
    ...(item === undefined ? [] : ['--item', item]),
    '--no-follow',
  ]);
  if (started.exitCode !== 0) return started;
  const ran = await settle(fixture.env, fixture.projectRoot);
  return {
    exitCode: ran.find(output => output.exitCode !== 0)?.exitCode ?? 0,
    stdout: started.stdout + ran.map(output => output.stdout).join(''),
    stderr: started.stderr + ran.map(output => output.stderr).join(''),
  };
}

test('a run on an item opens its asks when it completes; they are listed, answered and withdrawn by ref', async () => {
  const fixture = await makeFixture();
  expect((await listed(fixture)).length).toBe(0);
  const watch = await startWatch(fixture);
  try {
    const started = await run(fixture, 'leave-asks', 'issue-1');
    expect(started.exitCode).toBe(0);

    const items = await listed(fixture);
    // Both asks open at the same time; the queue does not order them within the set.
    expect(items.map(item => item.message).sort()).toEqual(['Keep it?', 'Rename it?']);
    for (const item of items) {
      expect(item.run).toBeUndefined();
      expect(item.item?.key).toBe('issue-1');
      expect(item.askedIn?.workflow).toBe('leave-asks');
      expect(item.options.map(option => option.id)).toEqual(['keep', 'drop', 'other']);
      expect(item.options[0]?.cost).toBe('One more flag to maintain.');
    }
    const first = items.find(item => item.message === 'Keep it?');
    const second = items.find(item => item.message === 'Rename it?');
    if (first === undefined || second === undefined) throw new Error('Expected two asks');
    // The text names each as an open ask on its item, and reads one by its ref.
    const text = (await runCli(fixture, route.attention, ['workflow', 'attention'])).stdout;
    expect(text).toContain('2 item(s) need attention');
    expect(text).toContain(`${first.ref}  open ask`);
    expect(text).toContain('item issue-1');
    expect(text).not.toContain('paused');
    const one = await runCli(fixture, route.attention, [
      'workflow',
      'attention',
      '--ref',
      first.ref,
    ]);
    expect(one.exitCode).toBe(0);
    expect(one.stdout).toContain('Keep it?');
    for (const item of items)
      await watch.next(
        'attention',
        line => line.type === 'attention' && (line.item as { ref?: string }).ref === item.ref
      );

    // The answer records who gave it and through which surface.
    const answered = await runCli(fixture, route.answer, [
      'workflow',
      'answer',
      '--ref',
      first.ref,
      '--choose',
      'keep',
      '--as',
      'planner',
      '--json',
    ]);
    expect(JSON.parse(answered.stdout)).toEqual({
      ok: true,
      ref: first.ref,
      answered: 'ask',
      action: 'answer',
      unchanged: false,
      item: expect.objectContaining({ ref: first.ref }),
      settled: false,
      starts: [],
    });
    expect(
      await watch.next('resolved', line => line.type === 'resolved' && line.ref === first.ref)
    ).toMatchObject({
      reason: 'answered',
      answeredVia: 'cli',
      answeredBy: { declared: 'planner' },
    });

    // A different answer to an answered ask is refused; the same one changes nothing. The
    // refusal is the process boundary: its JSON on stdout and exit code 1.
    const differently = await spawnCli(fixture, [
      'workflow',
      'answer',
      '--ref',
      first.ref,
      '--choose',
      'drop',
      '--json',
    ]);
    expect(differently.exitCode).toBe(2);
    expect(JSON.parse(differently.stdout)).toMatchObject({
      ok: false,
      refusal: { code: 'already_answered' },
    });
    const again = await runCli(fixture, route.answer, [
      'workflow',
      'answer',
      '--ref',
      first.ref,
      '--choose',
      'keep',
      '--json',
    ]);
    expect(JSON.parse(again.stdout)).toMatchObject({ ok: true, unchanged: true });

    const withdrawn = await runCli(fixture, route.withdraw, [
      'workflow',
      'withdraw',
      '--ref',
      second.ref,
      '--json',
    ]);
    expect(JSON.parse(withdrawn.stdout)).toMatchObject({
      ok: true,
      action: 'withdraw',
      settled: true,
    });
    expect(
      await watch.next('resolved', line => line.type === 'resolved' && line.ref === second.ref)
    ).toMatchObject({ reason: 'withdrawn' });
    expect(await listed(fixture)).toEqual([]);

    // The item read shows both closes and the settled set, once.
    const read = itemReadSchema.parse(
      JSON.parse(
        (
          await runCli(fixture, route.item, [
            'item',
            'get',
            '--project',
            'project',
            '--item',
            'issue-1',
            '--json',
          ])
        ).stdout
      )
    );
    // No asks-settled binding is registered, so nothing follows the settled set: the asking
    // run stopped the item, and attention lists it for a decision.
    const [askingRun] = read.runs;
    expect(read.questions).toEqual([
      expect.objectContaining({
        kind: 'stopped',
        stoppedIn: expect.objectContaining({ runId: askingRun?.id }),
      }),
    ]);
    expect(read.standing.state).toBe('stopped');
    expect((await listedAll(fixture)).map(item => item.kind)).toEqual(['stopped']);
    expect(read.answers.map(answer => answer.kind)).toEqual(['ask', 'ask', 'asks_settled']);
    expect(read.answers[2]).toMatchObject({ answered: 1, withdrawn: 1 });
    // The history says what was asked and what the chosen option does, from the ask's row.
    expect(read.answers[0]).toMatchObject({
      question: 'Keep it?',
      chosen: { id: 'keep', does: 'Keep the flag.' },
    });
    expect(read.answers[1]).toMatchObject({ question: 'Rename it?', withdrawn: true });
    const history = (
      await runCli(fixture, route.item, [
        'item',
        'get',
        '--project',
        'project',
        '--item',
        'issue-1',
      ])
    ).stdout;
    expect(history).toContain('ask "Keep it?" answered keep');
    expect(history).toContain('(Keep the flag.)');

    // A second completed run replaces the first run's open asks. The watch must have seen them
    // open before the third run replaces them, or it has nothing to resolve.
    expect((await run(fixture, 'leave-asks', 'issue-1')).exitCode).toBe(0);
    const replaced = (await listed(fixture)).map(item => item.ref);
    expect(replaced).toHaveLength(2);
    for (const ref of replaced)
      await watch.next(
        'attention',
        line => line.type === 'attention' && (line.item as { ref?: string }).ref === ref
      );
    expect((await run(fixture, 'leave-asks', 'issue-1')).exitCode).toBe(0);
    const now = (await listed(fixture)).map(item => item.ref);
    expect(now.some(ref => replaced.includes(ref))).toBe(false);
    for (const ref of replaced)
      expect(
        await watch.next('resolved', line => line.type === 'resolved' && line.ref === ref)
      ).toMatchObject({ reason: 'replaced' });
  } finally {
    await watch.close();
  }
}, 30_000);

test('a workflow that declares asks is refused at start without an item, and no run exists', async () => {
  const fixture = await makeFixture();
  const result = await run(fixture, 'leave-asks');
  expect(result.exitCode).toBe(2);
  expect(`${result.stdout}${result.stderr}`).toContain(
    "declares returns.asks 'asks', so it runs on an item"
  );
  const runs = JSON.parse(
    (await runCli(fixture, route.runs, ['workflow', 'runs', '--all', '--json'])).stdout
  ) as { runs: { status: string }[] };
  // Refused in preparation, so no run exists to read as cancelled.
  expect(runs.runs).toEqual([]);
});

test('the asks of a workflow that declares its options carry them; a recommendation outside them fails the node', async () => {
  const fixture = await makeFixture();
  expect((await run(fixture, 'declared', 'issue-3')).exitCode).toBe(0);
  const [item, ...others] = await listed(fixture);
  expect(others).toEqual([]);
  expect(item?.message).toBe('Land it?');
  expect(item?.options).toEqual([
    expect.objectContaining({ id: 'send-back', does: 'The builder continues.', cost: 'A round.' }),
    expect.objectContaining({
      id: 'take-as-is',
      does: 'The change goes on as it is.',
      cost: 'Nothing more is built.',
    }),
    expect.objectContaining({ id: 'other' }),
  ]);

  const stray = await run(fixture, 'declared-stray', 'issue-4');
  expect(stray.exitCode).not.toBe(0);
  // The refusal the run records names the declared ids; the stray one alone would not tell a
  // retry what to write.
  const [strayRun] = itemReadSchema.parse(
    JSON.parse(
      (
        await runCli(fixture, route.item, [
          'item',
          'get',
          '--project',
          'project',
          '--item',
          'issue-4',
          '--json',
        ])
      ).stdout
    )
  ).runs;
  const got = await runCli(fixture, route.get, ['workflow', 'get', String(strayRun?.id)]);
  expect(got.stdout).toMatch(/send-back.*take-as-is/);
  expect((await listed(fixture)).map(listedItem => listedItem.item?.key)).toEqual(['issue-3']);
});
