// @archon-test-isolated
// @archon-test-scheduled
/**
 * `archon workflow attention --watch` as its own process against a real SQLite store.
 *
 * The runs here are launched after the watch started, by other processes, so every line
 * the watch prints can only have come from the persisted store: no in-process emitter
 * is shared between the watcher and the run.
 */
import { multiAttentionWorkflows } from '../test-support/multi-attention-fixture';
import {
  attentionQueueItemSchema,
  isHeldByRun,
  heldRunOf,
} from '@archon/workflows/attention-queue';
import { afterEach, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { removeTempTree } from '@archon/paths/test-utils';
import { requestRunLiveOwnerStop } from '@archon/core/services/run-live-owner';
import { requestDetachedRunStop } from '@archon/core/services/run-owner-stop';

const CLI_PATH = resolve(import.meta.dir, '..', 'cli.ts');
const cleanupPaths: string[] = [];
const activeRunIds = new Set<string>();
const watchers = new Set<Bun.Subprocess>();

afterEach(async () => {
  for (const watcher of watchers) {
    watcher.kill('SIGKILL');
    await watcher.exited;
  }
  watchers.clear();
  for (const runId of activeRunIds) {
    try {
      const target = await requestDetachedRunStop(runId);
      await target.stop();
    } catch {
      // A finished owner has already removed its endpoint.
    }
  }
  activeRunIds.clear();
  for (const path of cleanupPaths.splice(0)) await removeTempTree(path);
});

interface Fixture {
  projectRoot: string;
  archonHome: string;
}

function makeFixture(workflows: Record<string, string>): Fixture {
  const root = mkdtempSync(join(tmpdir(), 'archon-attention-watch-'));
  cleanupPaths.push(root);
  const projectRoot = join(root, 'project');
  const workflowsDir = join(projectRoot, '.archon', 'workflows');
  mkdirSync(workflowsDir, { recursive: true });
  for (const [name, body] of Object.entries(workflows))
    writeFileSync(join(workflowsDir, `${name}.yaml`), body);
  return { projectRoot, archonHome: join(root, 'home') };
}

function spawnCli(fixture: Fixture, args: string[]): Bun.Subprocess<'ignore', 'pipe', 'pipe'> {
  return Bun.spawn([process.execPath, CLI_PATH, ...args], {
    cwd: fixture.projectRoot,
    env: {
      ...process.env,
      ARCHON_HOME: fixture.archonHome,
      DATABASE_URL: '',
      WORKFLOW_ID: '',
      ARCHON_NODE_EXECUTION: '',
    },
    stdin: 'ignore',
    stdout: 'pipe',
    stderr: 'pipe',
  });
}

async function runCli(
  fixture: Fixture,
  args: string[]
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  const child = spawnCli(fixture, args);
  const [exitCode, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  return { exitCode, stdout, stderr };
}

async function launchDetached(fixture: Fixture, workflow: string): Promise<string> {
  const { exitCode, stdout, stderr } = await runCli(fixture, [
    'workflow',
    'run',
    workflow,
    'attention watch integration',
    '--folder',
    '--detach',
    '--json',
  ]);
  if (exitCode !== 0) throw new Error(`Detached launcher failed: ${stderr || stdout}`);
  const { runId } = JSON.parse(stdout.trim()) as { runId: string };
  activeRunIds.add(runId);
  return runId;
}

/** Poll `workflow get` until the run reports `status`. */
async function statusOf(fixture: Fixture, runId: string, status: string): Promise<void> {
  let last = '';
  for (const deadline = Date.now() + 60_000; Date.now() < deadline; await Bun.sleep(100)) {
    const { stdout } = await runCli(fixture, ['workflow', 'get', runId, '--json']);
    last = stdout;
    if ((JSON.parse(stdout) as { status?: string }).status === status) return;
  }
  throw new Error(`run ${runId} never reported ${status}: ${last}`);
}

type Line = Record<string, unknown> & { type: string; cursor?: string };

interface Watcher {
  lines: Line[];
  next(what: string, match: (line: Line) => boolean, timeoutMs?: number): Promise<Line>;
  /**
   * SIGTERM, which the watch answers by exiting 0. Windows has no signal to deliver: the
   * kill terminates the child, so only POSIX proves the graceful exit.
   */
  stop(): Promise<void>;
}

/**
 * Start `workflow attention --watch --json` and parse its stdout line by line: the full
 * protocol unless `extra` is given without `--protocol`.
 */
function startWatch(fixture: Fixture, extra: string[] = ['--protocol']): Watcher {
  const child = spawnCli(fixture, [
    'workflow',
    'attention',
    '--watch',
    '--json',
    '--all',
    ...extra,
  ]);
  watchers.add(child);
  const lines: Line[] = [];
  const stdout = (async (): Promise<void> => {
    const decoder = new TextDecoder();
    let text = '';
    for await (const chunk of child.stdout) {
      text += decoder.decode(chunk, { stream: true });
      for (let newline = text.indexOf('\n'); newline !== -1; newline = text.indexOf('\n')) {
        lines.push(JSON.parse(text.slice(0, newline)) as Line);
        text = text.slice(newline + 1);
      }
    }
  })();
  const stderr = new Response(child.stderr).text();
  return {
    lines,
    async next(what, match, timeoutMs = 60_000): Promise<Line> {
      const deadline = Date.now() + timeoutMs;
      for (;;) {
        const found = lines.find(match);
        if (found) return found;
        if (child.exitCode !== null || Date.now() > deadline)
          throw new Error(
            `no ${what} line (exit ${String(child.exitCode)}): ${JSON.stringify(lines)}\n${await Promise.race([stderr, Bun.sleep(100).then(() => '')])}`
          );
        await Bun.sleep(25);
      }
    },
    async stop(): Promise<void> {
      child.kill('SIGTERM');
      const exitCode = await child.exited;
      await stdout;
      watchers.delete(child);
      if (process.platform !== 'win32') expect(exitCode).toBe(0);
    },
  };
}

const ofRun =
  (runId: string, type: string) =>
  (line: Line): boolean =>
    line.type === type &&
    (line.runId === runId ||
      (line.item as { run?: { id: string } } | undefined)?.run?.id === runId);

const ASK =
  'name: watch-ask\ndescription: Attention watch fixture.\nnodes:\n' +
  '  - id: warmup\n    bash: "echo ready"\n' +
  '  - id: ask\n    depends_on: [warmup]\n    wait:\n      attention: "Ship it?"\n' +
  '  - id: finish\n    depends_on: [ask]\n    bash: "echo done"\n';

const RED =
  'name: watch-red\ndescription: Attention watch fixture.\nreturns: { node: verdict, outcome: green }\nnodes:\n' +
  '  - id: verdict\n    bash: |\n      echo \'{"green": false, "summary": "main is red: lint fails on dev"}\'\n' +
  '    output_format:\n      type: object\n      properties:\n        green: { type: boolean }\n        summary: { type: string }\n' +
  '      required: [green, summary]\n';

test('a launch failure reaches protocol and text watchers without diagnostics', async () => {
  const fixture = makeFixture({
    'launch-proof':
      'name: launch-proof\ndescription: Launch failure.\nnodes:\n  - id: one\n    bash: echo unreachable\n',
  });
  // A project with a base to read its definitions from, whose worktree setup fails.
  writeFileSync(
    join(fixture.projectRoot, '.archon', 'config.yaml'),
    'worktree:\n  postCreate:\n    - echo setup-diagnostic >&2; exit 3\n'
  );
  const remote = join(fixture.projectRoot, '..', 'remote.git');
  for (const args of [
    ['init', '-q', '--initial-branch=main'],
    ['add', '-A'],
    ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'base'],
    ['init', '-q', '--bare', '--initial-branch=main', remote],
    ['remote', 'add', 'origin', remote],
    ['push', '-q', 'origin', 'main'],
  ])
    expect(
      await Bun.spawn(['git', ...args], { cwd: fixture.projectRoot, stdout: 'ignore' }).exited
    ).toBe(0);
  const who = await runCli(fixture, ['trigger', 'whoami']);
  expect(who.exitCode).toBe(0);
  const { runAsUserId } = JSON.parse(who.stdout);
  const config = join(fixture.projectRoot, 'trigger.json');
  writeFileSync(
    config,
    JSON.stringify({
      version: 1,
      sourceInstanceId: 'launch-test',
      binding: {
        bindingId: 'launch-test',
        bindingRevision: null,
        hostId: 'launch-test',
        runAsUserId,
        resource: 'launch-test',
        overlap: 'queue',
        launch: {
          cwd: fixture.projectRoot,
          workflowName: 'launch-proof',
          inputs: {},
          isolation: { kind: 'default' },
        },
      },
    })
  );
  const watch = startWatch(fixture);
  await watch.next('ready', line => line.type === 'ready');
  const textChild = spawnCli(fixture, ['workflow', 'attention', '--watch', '--protocol', '--all']);
  watchers.add(textChild);
  let text = '';
  const reader = textChild.stdout.getReader();
  const decoder = new TextDecoder();
  const readUntil = async (expected: string): Promise<void> => {
    while (!text.includes(expected)) {
      const next = await reader.read();
      if (next.done) throw new Error(`Watch ended: ${text}`);
      text += decoder.decode(next.value, { stream: true });
    }
  };
  try {
    await readUntil('Ctrl-C stops.');
    const fire = await runCli(fixture, ['trigger', 'fire', '--config', config]);
    expect(fire.exitCode).toBe(0);
    const terminal = await watch.next('launch failure', line => line.type === 'terminal', 10_000);
    expect(terminal).toMatchObject({
      status: 'failed',
      cause: null,
      reason: ['launch failed before the first node'],
    });
    const runId = terminal.runId as string;
    await readUntil('launch failed before the first node');
    expect(text).toContain(runId);
    const detail = JSON.parse((await runCli(fixture, ['workflow', 'get', runId, '--json'])).stdout);
    expect(detail.metadata.error).toContain('setup-diagnostic');
    for (const output of [text, JSON.stringify(watch.lines)]) {
      expect(output).not.toContain('setup-diagnostic');
      expect(output).not.toContain('Could not create isolated workspace');
      expect(output).not.toContain(fixture.projectRoot);
    }
  } finally {
    await watch.stop();
    textChild.kill('SIGKILL');
    await textChild.exited;
    watchers.delete(textChild);
    reader.releaseLock();
  }
}, 30_000);

test('a run that completes with a failed outcome says why on its watch line and in get', async () => {
  const fixture = makeFixture({ 'watch-red': RED });
  // `ready` is the only line that says the watch has read its starting position; a run
  // launched before it can end ahead of that position and never reach the stream.
  const watch = startWatch(fixture);
  await watch.next('ready', line => line.type === 'ready');
  const runId = await launchDetached(fixture, 'watch-red');
  expect(await watch.next('terminal', ofRun(runId, 'terminal'))).toMatchObject({
    status: 'completed',
    outcome: 'failed',
    needs: 'look',
    reason: ['summary: main is red: lint fails on dev'],
  });
  await watch.stop();
  activeRunIds.delete(runId);
  const got = await runCli(fixture, ['workflow', 'get', runId]);
  expect(got.stdout).toContain('Reason: summary: main is red: lint fails on dev');
  const json = JSON.parse((await runCli(fixture, ['workflow', 'get', runId, '--json'])).stdout);
  expect(json).toMatchObject({ reason: ['summary: main is red: lint fails on dev'] });
}, 120_000);

test('the quiet watch writes an open ask to a pipe while it is still running', async () => {
  const fixture = makeFixture({ 'watch-ask': ASK });
  const runId = await launchDetached(fixture, 'watch-ask');
  await statusOf(fixture, runId, 'paused');
  const watch = startWatch(fixture, []);
  expect(await watch.next('attention', ofRun(runId, 'attention'), 15_000)).toMatchObject({
    snapshot: true,
    needs: 'answer',
  });
  await watch.stop();
}, 120_000);

test('a run launched after the watch reaches it from the store alone, and --after replays it', async () => {
  const fixture = makeFixture({ 'watch-ask': ASK, 'watch-red': RED });
  const watch = startWatch(fixture);
  await watch.next('ready', line => line.type === 'ready');

  const runId = await launchDetached(fixture, 'watch-ask');
  const opened = await watch.next('attention', ofRun(runId, 'attention'));
  const single = await runCli(fixture, ['workflow', 'attention', runId, '--json']);
  expect(opened.item).toEqual((JSON.parse(single.stdout) as { item: unknown }).item);
  expect(opened.project).toEqual((opened.item as { project: unknown }).project);

  const occurrence = (opened.item as { run: { occurrence: string } }).run.occurrence;
  const answered = await runCli(fixture, [
    'workflow',
    'answer',
    runId,
    '--occurrence',
    occurrence,
    '--text',
    'yes',
  ]);
  if (answered.exitCode !== 0) throw new Error(`answer failed: ${answered.stderr}`);
  activeRunIds.delete(runId);
  expect(await watch.next('resolved', ofRun(runId, 'resolved'))).toMatchObject({
    occurrence,
    reason: 'answered',
    answeredVia: 'cli',
  });
  const terminal = await watch.next('terminal', ofRun(runId, 'terminal'));
  const got = JSON.parse((await runCli(fixture, ['workflow', 'get', runId, '--json'])).stdout) as {
    status: string;
    outcome: string | null;
  };
  expect(terminal).toMatchObject({ status: got.status, outcome: got.outcome });

  await watch.stop();
  expect(
    JSON.parse((await runCli(fixture, ['workflow', 'get', runId, '--json'])).stdout) as object
  ).toEqual(got);

  // Everything after the attention line happened before this watch started.
  const replay = startWatch(fixture, ['--protocol', '--after', String(opened.cursor)]);
  const replayed = await replay.next('replayed terminal', ofRun(runId, 'terminal'));
  expect(replayed).toEqual(terminal);
  expect(replay.lines.filter(ofRun(runId, 'attention'))).toEqual([]);
  await replay.stop();

  // `--after` also works directly with `--watch` without `--protocol`.
  const redId = await launchDetached(fixture, 'watch-red');
  await statusOf(fixture, redId, 'completed');
  activeRunIds.delete(redId);
  const quietReplay = startWatch(fixture, ['--after', String(opened.cursor)]);
  expect(await quietReplay.next('quiet replayed terminal', ofRun(redId, 'terminal'))).toMatchObject(
    {
      status: 'completed',
      outcome: 'failed',
      needs: 'look',
    }
  );
  await quietReplay.stop();
}, 180_000);

test('the text stream reports a failed run resuming', async () => {
  const fixture = makeFixture({
    'watch-fail':
      'name: watch-fail\ndescription: Resume stream fixture.\nnodes:\n' +
      '  - id: warmup\n    bash: "echo ready"\n' +
      '  - id: fail\n    depends_on: [warmup]\n    bash: "exit 1"\n',
  });
  const child = spawnCli(fixture, ['workflow', 'attention', '--watch', '--protocol', '--all']);
  watchers.add(child);
  const reader = child.stdout.getReader();
  const decoder = new TextDecoder();
  let text = '';
  const until = async (expected: string): Promise<void> => {
    while (!text.includes(expected)) {
      const { value, done } = await reader.read();
      if (done) throw new Error(`stdout ended before ${expected}: ${text}`);
      text += decoder.decode(value, { stream: true });
    }
  };
  try {
    await until('Ctrl-C stops.');
    const runId = await launchDetached(fixture, 'watch-fail');
    const failed = `Run ${runId} failed`;
    await until(`${failed}: node fail (exec_failed). Workflow watch-fail.`);
    const resumed = await runCli(fixture, [
      'workflow',
      'resume',
      runId,
      '--cwd',
      fixture.projectRoot,
      '--detach',
      '--json',
    ]);
    if (resumed.exitCode !== 0)
      throw new Error(`resume failed: ${resumed.stderr || resumed.stdout}`);
    const running = `Run ${runId} resumed (running).`;
    await until(running);
    expect(text.indexOf(failed)).toBeLessThan(text.indexOf(running));
    await statusOf(fixture, runId, 'failed');
    activeRunIds.delete(runId);
  } finally {
    reader.releaseLock();
    child.kill('SIGTERM');
    const exitCode = await child.exited;
    watchers.delete(child);
    if (process.platform !== 'win32') expect(exitCode).toBe(0);
  }
}, 180_000);

test('the text stream exits 0 at its first line after the reader closes stdout', async () => {
  const fixture = makeFixture({ 'watch-ask': ASK });
  const child = spawnCli(fixture, ['workflow', 'attention', '--watch', '--protocol', '--all']);
  watchers.add(child);
  const reader = child.stdout.getReader();
  const decoder = new TextDecoder();
  let text = '';
  while (!text.includes('Ctrl-C stops.')) {
    const { value, done } = await reader.read();
    if (done) throw new Error(`stdout ended before ready: ${text}`);
    text += decoder.decode(value, { stream: true });
  }
  await reader.cancel();

  await launchDetached(fixture, 'watch-ask');
  expect(await child.exited).toBe(0);
  watchers.delete(child);
}, 180_000);

test('a cursor this install did not issue exits 4 with a cursor_invalid line', async () => {
  const fixture = makeFixture({});
  const { exitCode, stdout } = await runCli(fixture, [
    'workflow',
    'attention',
    '--watch',
    '--protocol',
    '--json',
    '--after',
    'file:1.0',
  ]);
  expect(exitCode).toBe(4);
  expect(stdout.trim()).toBe('{"type":"error","error":"cursor_invalid","needs":"look"}');
}, 60_000);

test('an owner killed mid-run is reported as owner_lost and the row stays running', async () => {
  if (process.platform === 'win32') return;
  const fixture = makeFixture({
    'watch-hold':
      'name: watch-hold\ndescription: Owner-loss fixture.\nnodes:\n' +
      '  - id: hold\n    bash: "sleep 60; echo done"\n',
  });
  const watch = startWatch(fixture);
  await watch.next('ready', line => line.type === 'ready');
  const runId = await launchDetached(fixture, 'watch-hold');
  await statusOf(fixture, runId, 'running');

  const lease = await requestRunLiveOwnerStop(runId);
  const ownerPid = lease.pid;
  lease.release();
  process.kill(-ownerPid, 'SIGKILL');

  expect(await watch.next('owner_lost', ofRun(runId, 'owner_lost'))).toMatchObject({
    observedStatus: 'running',
  });
  await statusOf(fixture, runId, 'running');
  await watch.stop();

  const abandoned = await runCli(fixture, ['workflow', 'abandon', runId]);
  if (abandoned.exitCode !== 0) throw new Error(`abandon failed: ${abandoned.stderr}`);
  activeRunIds.delete(runId);
}, 180_000);

test('fan-out questions have independent stream identities and resolve second first', async () => {
  const fixture = makeFixture(multiAttentionWorkflows);
  const watch = startWatch(fixture);
  await watch.next('ready', line => line.type === 'ready');
  const parentId = await launchDetached(fixture, 'questions');
  const opened = [];
  for (const index of [0, 1]) {
    const line = await watch.next(`question ${index}`, line => {
      if (line.type !== 'attention') return false;
      const item = attentionQueueItemSchema.parse(line.item);
      const fanOut = heldRunOf(item)?.fanOut;
      return fanOut?.parentRunId === parentId && fanOut.index === index;
    });
    expect(line).toMatchObject({ workflow: 'question', parentRunId: parentId });
    const item = attentionQueueItemSchema.parse(line.item);
    if (!isHeldByRun(item)) throw new Error('Expected an item a run holds');
    opened.push(item);
  }
  const [first, second] = opened;
  expect(first.run.id).not.toBe(second.run.id);
  const answer = async (item: typeof first, choose: string) => {
    if (item.kind !== 'attention') throw new Error('Expected attention');
    const answered = await runCli(fixture, [
      'workflow',
      'answer',
      item.run.id,
      '--occurrence',
      item.run.occurrence,
      '--choose',
      choose,
    ]);
    expect(answered, answered.stdout + answered.stderr).toMatchObject({ exitCode: 0 });
    expect(await watch.next('resolved', ofRun(item.run.id, 'resolved'))).toMatchObject({
      occurrence: item.run.occurrence,
      reason: 'answered',
    });
  };
  await answer(second, 'defer');
  const remaining = await runCli(fixture, ['workflow', 'attention', first.run.id, '--json']);
  expect(remaining.exitCode).toBe(0);
  expect(JSON.parse(remaining.stdout).item).toEqual(first);
  expect(watch.lines.filter(ofRun(first.run.id, 'resolved'))).toEqual([]);
  await statusOf(fixture, parentId, 'paused');
  await answer(first, 'accept');
  expect(await watch.next('parent completed', ofRun(parentId, 'terminal'))).toMatchObject({
    workflow: 'questions',
    parentRunId: null,
  });
  await statusOf(fixture, parentId, 'completed');
  activeRunIds.delete(parentId);
  await watch.stop();
}, 60_000);

test('answering an ask without a matching binding emits resolved with followUp skipped', async () => {
  const askSpec = JSON.stringify({
    summary: 'planned',
    asks: [
      {
        question: 'Keep the flag?',
        context: 'No trigger binding watches asks in this project.',
        options: [
          { id: 'keep', does: 'Keep it.', cost: 'None.' },
          { id: 'drop', does: 'Drop it.', cost: 'Breaks callers.' },
        ],
        recommendation: { option: 'keep', why: 'Safe.' },
        artifacts: [],
      },
    ],
  });
  const fixture = makeFixture({
    'leave-ask':
      'name: leave-ask\ndescription: Leaves one ask.\nmutates_checkout: false\n' +
      'returns: { node: decide, asks: asks }\nnodes:\n' +
      `  - id: decide\n    bash: |\n      echo '${askSpec}'\n` +
      '    output_format:\n      type: object\n      properties:\n        summary: { type: string }\n      required: [summary]\n',
  });
  // Initialize schema before starting the watcher so the SQLite store exists.
  const pre = await runCli(fixture, ['workflow', 'attention', '--all', '--json']);
  expect(pre.exitCode).toBe(0);

  const watch = startWatch(fixture);
  await watch.next('ready', line => line.type === 'ready');

  const runResult = await runCli(fixture, [
    'workflow',
    'run',
    'leave-ask',
    'go',
    '--folder',
    '--item',
    'issue-1',
  ]);
  expect(runResult.exitCode).toBe(0);

  const opened = await watch.next(
    'ask attention',
    line =>
      line.type === 'attention' &&
      typeof (line.item as { ref?: unknown } | undefined)?.ref === 'string' &&
      (line.item as { ref: string }).ref.startsWith('ask:')
  );
  const askRef = (opened.item as { ref: string }).ref;

  const answered = await runCli(fixture, [
    'workflow',
    'answer',
    '--ref',
    askRef,
    '--choose',
    'keep',
  ]);
  expect(answered, answered.stdout + answered.stderr).toMatchObject({ exitCode: 0 });

  const resolved = await watch.next(
    'ask resolved',
    line => line.type === 'resolved' && line.ref === askRef
  );
  expect(resolved).toMatchObject({
    type: 'resolved',
    ref: askRef,
    reason: 'answered',
    followUp: { status: 'skipped', reason: 'no_matching_binding' },
  });
  await watch.stop();
}, 60_000);
