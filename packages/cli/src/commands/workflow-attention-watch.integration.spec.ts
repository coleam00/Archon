// @archon-test-isolated
/**
 * `workflow attention --watch` against a real SQLite store.
 *
 * Five cases run the watch as its own process, because the process is what they prove:
 * a watch sees runs another process starts and answers from the persisted store alone
 * and exits 0 on SIGTERM (the same case runs the quiet watch and an `--after` replay
 * through the CLI command in this process); it exits 0 when its reader closes stdout, with or without a
 * line to write; it ends while a read hangs; and a cursor it did not issue exits 4. The rest watch through the engine in this process, where the runs
 * also execute: `workflow run` records the start, and its admitted start runs here as its
 * `start execute` owner would (`in-process-executor` keeps it from spawning one).
 */
import { multiAttentionWorkflows } from '../test-support/multi-attention-fixture';
import {
  attentionQueueItemSchema,
  isHeldByRun,
  heldRunOf,
} from '@archon/workflows/attention-queue';
import { type AttentionQueueScope } from '@archon/workflows/attention-query';
import { attentionWatchReader } from '@archon/workflows/attention-needs';
import type { WorkflowHost } from '@archon/core/workflows/host-store';
import { afterEach, expect, spyOn, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { removeTempTree } from '@archon/paths/test-utils';
import { captureWorkflowCommand } from '../test-support/command';
import { registerLocalProject } from '@archon/core/handlers/register-local-project';
import { HeadlessPlatform } from '@archon/core/workflows/headless-platform';
import { startAdmittedResourceStart } from '@archon/core/workflows/resource-start-host';
import { queuedStarts } from '../test-support/in-process-executor';
import { workflowGetCommand } from './workflow';
import { operatorOperationCommand } from './operator-operations';
import { continueResumedRun } from './workflow-control';
import { workflowAttentionCommand, type WorkflowAttentionOptions } from './workflow-attention';
import { attentionStreamText } from './workflow-attention-text';

const CLI_PATH = resolve(import.meta.dir, '..', 'cli.ts');
const HUNG_WATCH_PATH = resolve(import.meta.dir, 'fixtures', 'hung-attention-watch.ts');
const cleanupPaths: string[] = [];
const watchers = new Set<Bun.Subprocess>();

afterEach(async () => {
  for (const watcher of watchers) {
    watcher.kill('SIGKILL');
    await watcher.exited;
  }
  watchers.clear();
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
      ARCHON_TELEMETRY_DISABLED: '1',
      DATABASE_URL: '',
      WORKFLOW_ID: '',
      ARCHON_NODE_EXECUTION: '',
    },
    stdin: 'ignore',
    stdout: 'pipe',
    stderr: 'pipe',
  });
}

/** Run `body` against the fixture's store in this process; the run nodes execute here too. */
async function inProcess(
  fixture: Fixture,
  body: (host: WorkflowHost, stdout: StdoutCapture) => Promise<void>
): Promise<{ stdout: string }> {
  const result = await captureWorkflowCommand(
    fixture.archonHome,
    async host => {
      // Over captureCommand's own stdout capture, so a step can read what the step before
      // it wrote; the capture still holds console.log output for the caller.
      const stdout = captureStdout();
      try {
        await body(host, stdout);
      } finally {
        stdout.restore();
      }
    },
    { WORKFLOW_ID: '', ARCHON_NODE_EXECUTION: '' }
  );
  expect(result.status, result.output).toBe(0);
  return result;
}

interface StdoutCapture {
  /** Everything written to stdout since the last take. */
  take(): string;
  restore(): void;
}

/** JSON commands write through process.stdout, not console.log. */
function captureStdout(): StdoutCapture {
  let written = '';
  const spy = spyOn(process.stdout, 'write').mockImplementation(((
    chunk: unknown,
    callback?: unknown
  ) => {
    written += String(chunk);
    if (typeof callback === 'function') callback();
    return true;
  }) as typeof process.stdout.write);
  return {
    take() {
      const taken = written;
      written = '';
      return taken;
    },
    restore: () => spy.mockRestore(),
  };
}

/**
 * `workflow run --workflow <workflow> --project <the fixture's project> --json` in this
 * process, on the project registered as `archon project add [--folder]` does, then its
 * admitted start executed here until the run pauses or ends. Throws what the execution throws.
 */
async function startInProcess(
  host: WorkflowHost,
  fixture: Fixture,
  workflow: string,
  folder: boolean
): Promise<void> {
  const registered = await registerLocalProject(host.records.codebases, {
    path: fixture.projectRoot,
    folder,
  });
  if (registered.status !== 'registered') throw new Error('project add refused');
  const handedOff = queuedStarts().length;
  const flags = {
    workflow,
    project: registered.result.codebaseId,
    message: 'attention watch integration',
  };
  expect(
    await operatorOperationCommand(host, 'runStart', flags, true, process.env, fixture.projectRoot)
  ).toBe(0);
  const [start] = queuedStarts().slice(handedOff);
  if (!start) throw new Error(`The start of ${workflow} was not handed off`);
  await startAdmittedResourceStart({
    host,
    hostId: start.hostId,
    requestId: start.requestId,
    createDelivery: async (run, conversationId) => ({
      platform: new HeadlessPlatform(),
      conversationId,
      run,
    }),
  });
}

/** A folder project's run, started here; the watch lines name it, and a failed run is the caller's to judge. */
async function runInProcess(host: WorkflowHost, fixture: Fixture, workflow: string) {
  await startInProcess(host, fixture, workflow, true).catch(() => undefined);
}

type Line = Record<string, unknown> & { type: string; cursor?: string };

interface Watch {
  lines: Line[];
  next(what: string, match: (line: Line) => boolean, timeoutMs?: number): Promise<Line>;
}

async function nextLine(
  lines: Line[],
  what: string,
  match: (line: Line) => boolean,
  ended: () => string | undefined,
  timeoutMs: number
): Promise<Line> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const found = lines.find(match);
    if (found) return found;
    const end = ended();
    if (end !== undefined || Date.now() > deadline)
      throw new Error(`no ${what} line (${end ?? 'timed out'}): ${JSON.stringify(lines)}`);
    await Bun.sleep(10);
  }
}

const ALL: AttentionQueueScope = { kind: 'all' };

/** The protocol stream `--watch --protocol --all` writes, read through the engine here. */
async function watchInProcess(host: WorkflowHost): Promise<Watch & { close(): Promise<void> }> {
  const read = attentionWatchReader('protocol', { resumed: false });
  const lines: Line[] = [];
  const watch = await host.engine.watchAttention(
    line => {
      const classified = read(line);
      // The CLI writes the same object with JSON.stringify.
      if (classified) lines.push(JSON.parse(JSON.stringify(classified)) as Line);
    },
    { scope: ALL, pollIntervalMs: 20 }
  );
  return {
    lines,
    next: (what, match, timeoutMs = 15_000) =>
      nextLine(lines, what, match, () => undefined, timeoutMs),
    close: () => watch.close(),
  };
}

/**
 * `workflow attention --watch --json --all`, run by the CLI command in this process so its
 * option handling and the lines it writes are the subject. It runs until SIGTERM, which
 * the caller sends only while no run executes here: an owned run listens for it too.
 */
function cliWatchInProcess(
  host: WorkflowHost,
  fixture: Fixture,
  stdout: StdoutCapture,
  opts: Omit<WorkflowAttentionOptions, 'labels'>
): Watch & { stop(): Promise<number> } {
  stdout.take();
  const lines: Line[] = [];
  let pending = '';
  let exitCode: number | undefined;
  const done = workflowAttentionCommand(host, fixture.projectRoot, undefined, {
    watch: true,
    json: true,
    all: true,
    labels: [],
    ...opts,
  }).then(code => {
    exitCode = code;
    return code;
  });
  const collect = (): string | undefined => {
    pending += stdout.take();
    for (let newline = pending.indexOf('\n'); newline !== -1; newline = pending.indexOf('\n')) {
      lines.push(JSON.parse(pending.slice(0, newline)) as Line);
      pending = pending.slice(newline + 1);
    }
    return exitCode === undefined ? undefined : `exit ${String(exitCode)}`;
  };
  return {
    lines,
    next: (what, match, timeoutMs = 15_000) => nextLine(lines, what, match, collect, timeoutMs),
    stop(): Promise<number> {
      process.emit('SIGTERM');
      return done;
    },
  };
}

/** `workflow attention --watch --json --all --protocol` as its own process. */
function startWatch(fixture: Fixture): Watch & { stop(): Promise<void> } {
  const child = spawnCli(fixture, [
    'workflow',
    'attention',
    '--watch',
    '--json',
    '--all',
    '--protocol',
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
  return {
    lines,
    next: (what, match, timeoutMs = 30_000) =>
      nextLine(
        lines,
        what,
        match,
        () => (child.exitCode === null ? undefined : `exit ${String(child.exitCode)}`),
        timeoutMs
      ),
    /**
     * SIGTERM, which the watch answers by exiting 0. Windows has no signal to deliver: the
     * kill terminates the child, so only POSIX proves the graceful exit.
     */
    async stop(): Promise<void> {
      child.kill('SIGTERM');
      const exitCode = await child.exited;
      await stdout;
      watchers.delete(child);
      if (process.platform !== 'win32') expect(exitCode).toBe(0);
    },
  };
}

/** A run line names its run directly; an attention line names it through its item. */
const runOf = (line: Line): unknown =>
  line.runId ?? (line.item as { run?: { id: string } } | undefined)?.run?.id;

const ofWorkflow =
  (workflow: string, type: string) =>
  (line: Line): boolean =>
    line.type === type && line.workflow === workflow;

const ofRun =
  (runId: string, type: string) =>
  (line: Line): boolean =>
    line.type === type && runOf(line) === runId;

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

const FAIL =
  'name: watch-fail\ndescription: Attention watch fixture.\nnodes:\n  - id: fail\n    bash: "exit 1"\n';

test('a launch failure reaches the watch as a fixed reason, without its diagnostics', async () => {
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
    expect(spawnSync('git', args, { cwd: fixture.projectRoot }).status).toBe(0);
  await inProcess(fixture, async host => {
    const watch = await watchInProcess(host);
    try {
      await watch.next('ready', line => line.type === 'ready');
      await expect(startInProcess(host, fixture, 'launch-proof', false)).rejects.toThrow('exit 3');
      const terminal = await watch.next('launch failure', line => line.type === 'terminal');
      expect(terminal).toMatchObject({
        status: 'failed',
        cause: null,
        reason: ['launch failed before the first node'],
      });
      const runId = terminal.runId as string;
      expect((await host.deps.store.getWorkflowRun(runId))?.metadata.error).toContain(
        'setup-diagnostic'
      );
      const text = watch.lines
        .filter(line => line.type !== 'error')
        .flatMap(line => attentionStreamText(line as never, ALL))
        .join('\n');
      expect(text).toContain(runId);
      for (const output of [text, JSON.stringify(watch.lines)]) {
        expect(output).not.toContain('setup-diagnostic');
        expect(output).not.toContain('Could not create isolated workspace');
      }
      expect(JSON.stringify(terminal)).not.toContain(fixture.projectRoot);
      // It ran on no item, so attention keeps it, with the same fixed reason.
      const kept = await watch.next('kept', line => line.type === 'attention');
      expect(kept).toMatchObject({
        item: {
          kind: 'run_failed',
          failedIn: { runId },
          failed: { error: 'launch failed before the first node' },
        },
      });
    } finally {
      await watch.close();
    }
  });
}, 30_000);

test('a run that completes with a failed outcome says why on its watch line and in get', async () => {
  const fixture = makeFixture({ 'watch-red': RED });
  let runId = '';
  const got = await inProcess(fixture, async (host, stdout) => {
    const watch = await watchInProcess(host);
    try {
      // `ready` is the only line that says the watch has read its starting position; a run
      // started before it can end ahead of that position and never reach the stream.
      await watch.next('ready', line => line.type === 'ready');
      await runInProcess(host, fixture, 'watch-red');
      const terminal = await watch.next('terminal', ofWorkflow('watch-red', 'terminal'));
      runId = terminal.runId as string;
      expect(terminal).toMatchObject({
        status: 'completed',
        outcome: 'failed',
        needs: 'look',
        reason: ['summary: main is red: lint fails on dev'],
      });
    } finally {
      await watch.close();
    }
    expect(await workflowGetCommand(host, runId, false)).toBe(0);
    stdout.take();
    expect(await workflowGetCommand(host, runId, true)).toBe(0);
    expect(JSON.parse(stdout.take())).toMatchObject({
      reason: ['summary: main is red: lint fails on dev'],
    });
  });
  // `workflow get` without --json writes through console.log, which the capture holds.
  expect(got.stdout).toContain(`Reason: summary: main is red: lint fails on dev`);
}, 30_000);

test('a run started and answered by another process reaches the watch from the store alone; the quiet watch writes its open ask, and --after replays it', async () => {
  const fixture = makeFixture({ 'watch-ask': ASK });
  const watch = startWatch(fixture);
  await watch.next('ready', line => line.type === 'ready');
  await inProcess(fixture, async (host, stdout) => {
    await runInProcess(host, fixture, 'watch-ask');
    const opened = await watch.next('attention', ofWorkflow('watch-ask', 'attention'));
    const runId = runOf(opened) as string;
    stdout.take();
    expect(
      await workflowAttentionCommand(host, fixture.projectRoot, runId, { json: true, labels: [] })
    ).toBe(0);
    expect(opened.item).toEqual((JSON.parse(stdout.take()) as { item: unknown }).item);
    expect(opened.project).toEqual((opened.item as { project: unknown }).project);

    // A quiet watch started while the ask is open writes it from its first read.
    const quiet = cliWatchInProcess(host, fixture, stdout, {});
    try {
      expect(await quiet.next('open ask', ofRun(runId, 'attention'))).toMatchObject({
        snapshot: true,
        needs: 'answer',
      });
    } finally {
      expect(await quiet.stop()).toBe(0);
    }

    const { ref, run } = opened.item as { ref: string; run: { occurrence: string } };
    const { occurrence } = run;
    expect(
      await operatorOperationCommand(
        host,
        'attentionAnswer',
        { ref, text: 'yes' },
        false,
        process.env
      )
    ).toBe(0);
    expect(await watch.next('resolved', ofRun(runId, 'resolved'))).toMatchObject({
      occurrence,
      reason: 'answered',
      answeredVia: 'cli',
    });
    // An answer only records; the resume continues the run.
    await continueResumedRun(host, runId);
    const terminal = await watch.next('terminal', ofRun(runId, 'terminal'));
    stdout.take();
    expect(await workflowGetCommand(host, runId, true)).toBe(0);
    const got = JSON.parse(stdout.take()) as { status: string; outcome: string | null };
    expect(terminal).toMatchObject({ status: got.status, outcome: got.outcome });

    await watch.stop();

    // Everything after the attention line happened before this watch started.
    const replay = cliWatchInProcess(host, fixture, stdout, {
      protocol: true,
      after: String(opened.cursor),
    });
    try {
      expect(await replay.next('replayed terminal', ofRun(runId, 'terminal'))).toEqual(terminal);
      expect(replay.lines.filter(ofRun(runId, 'attention'))).toEqual([]);
    } finally {
      expect(await replay.stop()).toBe(0);
    }
  });
}, 60_000);

test('the text stream exits 0 at its first line after the reader closes stdout', async () => {
  const fixture = makeFixture({ 'watch-fail': FAIL });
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

  await inProcess(fixture, async host => {
    await runInProcess(host, fixture, 'watch-fail');
  });
  expect(await child.exited).toBe(0);
  watchers.delete(child);
}, 60_000);

// Windows has no safe check for a closed pipe (`utils/stdout-reader.ts`), as the docs say.
test.skipIf(process.platform === 'win32')(
  'a quiet watch with nothing to write exits 0 after its reader is gone',
  async () => {
    const child = spawnCli(makeFixture({}), ['workflow', 'attention', '--watch', '--all']);
    watchers.add(child);
    await child.stdout.cancel();
    // It says on stderr that it watches, so its start is over.
    const reader = child.stderr.getReader();
    const decoder = new TextDecoder();
    let text = '';
    while (!text.includes('Ctrl-C stops.')) {
      const { value, done } = await reader.read();
      if (done) throw new Error(`stderr ended before ready: ${text}`);
      text += decoder.decode(value, { stream: true });
    }
    expect(await child.exited).toBe(0);
    watchers.delete(child);
  },
  30_000
);

test.skipIf(process.platform === 'win32')(
  'a stopped watch ends although its read never returns',
  async () => {
    const child = Bun.spawn([process.execPath, HUNG_WATCH_PATH], {
      env: {
        ...process.env,
        ARCHON_HOME: makeFixture({}).archonHome,
        ARCHON_TELEMETRY_DISABLED: '1',
      },
      stdin: 'ignore',
      stdout: 'pipe',
      stderr: 'inherit',
    });
    watchers.add(child);
    const { value } = await child.stdout.getReader().read();
    expect(new TextDecoder().decode(value)).toContain('reading hangs');
    child.kill('SIGTERM');
    expect(await child.exited).toBe(0);
    watchers.delete(child);
  },
  30_000
);

test('a cursor this install did not issue exits 4 with a cursor_invalid line', async () => {
  const fixture = makeFixture({});
  const child = spawnCli(fixture, [
    'workflow',
    'attention',
    '--watch',
    '--protocol',
    '--json',
    '--after',
    'file:1.0',
  ]);
  const [exitCode, stdout] = await Promise.all([child.exited, new Response(child.stdout).text()]);
  expect(exitCode).toBe(4);
  expect(stdout.trim()).toBe('{"type":"error","error":"cursor_invalid","needs":"look"}');
}, 30_000);

test('fan-out questions have independent stream identities and resolve second first', async () => {
  const fixture = makeFixture(multiAttentionWorkflows);
  await inProcess(fixture, async (host, stdout) => {
    const watch = await watchInProcess(host);
    try {
      await watch.next('ready', line => line.type === 'ready');
      await runInProcess(host, fixture, 'questions');
      const opened = [];
      let parentId = '';
      for (const index of [0, 1]) {
        const line = await watch.next(`question ${index}`, line => {
          if (line.type !== 'attention') return false;
          const item = attentionQueueItemSchema.parse(line.item);
          const fanOut = heldRunOf(item)?.fanOut;
          if (fanOut?.index !== index) return false;
          parentId = fanOut.parentRunId;
          return true;
        });
        expect(line).toMatchObject({ workflow: 'question', parentRunId: parentId });
        const item = attentionQueueItemSchema.parse(line.item);
        if (!isHeldByRun(item)) throw new Error('Expected an item a run holds');
        opened.push(item);
      }
      const [first, second] = opened;
      expect(first.run.id).not.toBe(second.run.id);
      const answer = async (item: typeof first, choose: string) => {
        if (item.kind !== 'ask') throw new Error('Expected attention');
        expect(
          await operatorOperationCommand(
            host,
            'attentionAnswer',
            { ref: item.ref, choose: [choose] },
            false,
            process.env
          )
        ).toBe(0);
        expect(await watch.next('resolved', ofRun(item.run.id, 'resolved'))).toMatchObject({
          occurrence: item.run.occurrence,
          reason: 'answered',
        });
        // An answer only records; the resume continues the sub-run.
        await continueResumedRun(host, item.run.id);
      };
      await answer(second, 'defer');
      stdout.take();
      expect(
        await workflowAttentionCommand(host, fixture.projectRoot, first.run.id, {
          json: true,
          labels: [],
        })
      ).toBe(0);
      expect(JSON.parse(stdout.take()).item).toEqual(first);
      expect(watch.lines.filter(ofRun(first.run.id, 'resolved'))).toEqual([]);
      expect((await host.deps.store.getWorkflowRun(parentId))?.status).toBe('paused');
      await answer(first, 'accept');
      expect(await watch.next('parent completed', ofRun(parentId, 'terminal'))).toMatchObject({
        workflow: 'questions',
        parentRunId: null,
      });
      expect((await host.deps.store.getWorkflowRun(parentId))?.status).toBe('completed');
    } finally {
      await watch.close();
    }
  });
}, 30_000);
