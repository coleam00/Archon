// @archon-test-isolated
/**
 * `archon workflow wait <run-id>` against a REAL detached run, in a second process.
 *
 * This is #2745's regression boundary: the launching command returns, a separate
 * process waits on the run id it was handed, and that wait — not a `workflow get`
 * loop — is what learns the outcome. Every case here runs `wait` as its own OS
 * process against a real SQLite database, so a wake that only works in-process
 * would fail here. The detached executor, the waiter and, for a durable wait, the
 * `workflow run` following the run are the only processes; the third party that cancels,
 * abandons or signals the run is this test process.
 *
 * What does not need a second process (a wait after resume, sequential and expiring
 * durable waits, an attention wait releasing its owner) is proven in
 * workflow-wait-in-process.integration.spec.ts.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { removeTempTree } from '@archon/paths/test-utils';
import {
  probeRunOwner,
  requestRunLiveOwnerStop,
  startRunLiveOwner,
} from '@archon/core/services/run-live-owner';
import { requestDetachedRunStop } from '@archon/core/services/run-owner-stop';
import { signalWorkflowWait } from '@archon/core/db/workflows';
import { captureCommand, captureWorkflowCommand } from '../test-support/command';
import { operatorOperationCommand } from './operator-operations';
import {
  workflowWaitContextSchema,
  type WorkflowWaitContext,
} from '@archon/workflows/schemas/workflow-run';
import { archonDbPath, readArchonDb } from '../test-support/archon-db';

const cleanupPaths: string[] = [];
const activeRunIds = new Set<string>();
// The following `workflow run` processes a case started; each is stopped before its tree goes.
const followers: Bun.Subprocess[] = [];

// One explicit hook, not `trackTempRoots()`: a still-running process has to be stopped
// before its tree can go, and two hooks would leave registration order as the only
// thing keeping that correct.
afterEach(async () => {
  for (const follower of followers.splice(0)) {
    follower.kill('SIGKILL');
    await follower.exited;
  }
  for (const runId of activeRunIds) {
    try {
      const target = await requestDetachedRunStop(runId);
      await target.stop();
    } catch {
      // A completed owner has already removed its endpoint.
    }
  }
  activeRunIds.clear();
  for (const path of cleanupPaths.splice(0)) {
    await removeTempTree(path);
  }
});

const CLI_PATH = resolve(import.meta.dir, '..', 'cli.ts');
// A suite run inside a workflow node inherits its run identity; no command here is a node.
const NOT_A_NODE = { WORKFLOW_ID: '', ARCHON_NODE_EXECUTION: '', ARCHON_TRIGGER_HOST: '' };

interface Fixture {
  projectRoot: string;
  archonHome: string;
  env?: Record<string, string>;
}

function makeFixture(
  prefix: string,
  workflows: Record<string, string>,
  options: { env?: Record<string, string> } = {}
): Fixture {
  const fixtureRoot = mkdtempSync(join(tmpdir(), prefix));
  cleanupPaths.push(fixtureRoot);
  const archonHome = join(fixtureRoot, 'home');
  const projectRoot = join(fixtureRoot, 'project');
  const workflowsDir = join(projectRoot, '.archon', 'workflows');
  mkdirSync(workflowsDir, { recursive: true });
  for (const [name, body] of Object.entries(workflows)) {
    writeFileSync(join(workflowsDir, `${name}.yaml`), body);
  }
  return { projectRoot, archonHome, env: options.env };
}

async function runCli(
  fixture: Fixture,
  args: string[]
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  const child = Bun.spawn([process.execPath, CLI_PATH, ...args], {
    cwd: fixture.projectRoot,
    env: { ...process.env, ...NOT_A_NODE, ...fixture.env, ARCHON_HOME: fixture.archonHome },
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

/**
 * Assert the wait's exit code, naming the JSON envelope when it disagrees.
 *
 * `--json` always emits a reason — a failed wait writes `{ ok: false, error }` — and a
 * bare `expect(exitCode).toBe(0)` throws it away, leaving "expected 0, received 1" as
 * the only diagnostic. Windows CI failed five of these at once and reported nothing
 * about why; the reason was sitting in the payload the whole time.
 */
function expectWaitExit(
  result: { exitCode: number; payload: Record<string, unknown> },
  expected: number
): void {
  if (result.exitCode !== expected) {
    throw new Error(
      `wait exited ${String(result.exitCode)}, expected ${String(expected)} — payload: ${JSON.stringify(result.payload)}`
    );
  }
}

interface PendingWait {
  /**
   * Resolve once the wait has said, on stderr, that it is watching the run.
   *
   * This is the ordering a caller cannot otherwise establish. `waitForRunAttention`
   * is durable, so a waiter that attaches after a transition reports exactly the same
   * payload as one that was watching when it happened — which means a test can only
   * claim the wake half of the contract if it knows the watch had begun. Sleeping
   * first only made that likely; this makes it true or fails loudly.
   *
   * Rejects with everything the process wrote when it exits without announcing,
   * rather than leaving the caller to time out on a promise that will never settle.
   */
  attached(): Promise<{ observedStatus: string }>;
  settled(): Promise<{ exitCode: number; payload: Record<string, unknown> }>;
}

/**
 * Start `workflow wait` on a run id, or on an item, as its own process without awaiting it, with
 * no `--timeout` unless given.
 */
function startWait(
  fixture: Fixture,
  target: string | { item: string },
  timeoutSeconds?: number
): PendingWait {
  const child = Bun.spawn(
    [
      process.execPath,
      CLI_PATH,
      'workflow',
      'wait',
      ...(typeof target === 'string' ? [target] : ['--item', target.item]),
      '--json',
      ...(timeoutSeconds === undefined ? [] : ['--timeout', String(timeoutSeconds)]),
    ],
    {
      cwd: fixture.projectRoot,
      env: { ...process.env, ...NOT_A_NODE, ...fixture.env, ARCHON_HOME: fixture.archonHome },
      stdout: 'pipe',
      stderr: 'pipe',
    }
  );

  let announce: ((progress: { observedStatus: string }) => void) | undefined;
  let abandon: ((error: Error) => void) | undefined;
  const attached = new Promise<{ observedStatus: string }>((resolve, reject) => {
    announce = resolve;
    abandon = reject;
  });
  // A test that never asks about the attachment must not turn a legitimately
  // unannounced exit into an unhandled rejection.
  attached.catch(() => undefined);

  // One drain owns stderr: it hands the progress line over as it arrives and keeps
  // the whole text for `settled()`'s diagnostics. Two readers of the same stream
  // would leave which one saw what up to scheduling.
  const stderrText = (async (): Promise<string> => {
    const decoder = new TextDecoder();
    let text = '';
    let scanned = 0;
    const scan = (): void => {
      for (
        let newline = text.indexOf('\n', scanned);
        announce && newline !== -1;
        newline = text.indexOf('\n', scanned)
      ) {
        const line = text.slice(scanned, newline).trim();
        scanned = newline + 1;
        // Scan lines rather than assume the first one: `--json` silences logging, so
        // the progress envelope is normally alone here, but a diagnostic on stderr
        // must not be mistaken for it.
        let parsed: unknown;
        try {
          parsed = JSON.parse(line);
        } catch {
          continue;
        }
        const progress = parsed as { result?: unknown; observedStatus?: unknown };
        if (progress.result === 'waiting' && typeof progress.observedStatus === 'string') {
          announce({ observedStatus: progress.observedStatus });
          announce = undefined;
        }
      }
    };
    for await (const chunk of child.stderr) {
      text += decoder.decode(chunk, { stream: true });
      scan();
    }
    text += decoder.decode();
    scan();
    // Only when nothing was announced — `announce` is cleared the moment it fires.
    if (announce) abandon?.(new Error(`wait exited without announcing that it attached: ${text}`));
    return text;
  })();

  return {
    attached: (): Promise<{ observedStatus: string }> => attached,
    async settled(): Promise<{ exitCode: number; payload: Record<string, unknown> }> {
      const [exitCode, stdout, stderr] = await Promise.all([
        child.exited,
        new Response(child.stdout).text(),
        stderrText,
      ]);
      // `--json` silences logging, so stdout is exactly one (pretty-printed) document.
      let payload: Record<string, unknown>;
      try {
        payload = JSON.parse(stdout.trim()) as Record<string, unknown>;
      } catch {
        throw new Error(`wait emitted no JSON (exit ${String(exitCode)}): ${stdout}${stderr}`);
      }
      return { exitCode, payload };
    },
  };
}

/** Register the fixture's project as the folder project `wait`: a start names a registered project. */
async function registerProject(fixture: Fixture): Promise<void> {
  const added = await runCli(fixture, [
    ...['project', 'add', '--path', fixture.projectRoot, '--folder', '--name', 'wait'],
  ]);
  if (added.exitCode !== 0) throw new Error(`project add failed: ${added.stderr || added.stdout}`);
}

/** `workflow run` of `workflow` in the fixture's project; it follows the run unless told not to. */
function startArgs(workflow: string, item?: string): string[] {
  return [
    ...['workflow', 'run', '--workflow', workflow, '--project', 'wait'],
    ...['--message', 'run-attention wait integration'],
    ...(item === undefined ? [] : ['--item', item]),
  ];
}

/**
 * Start a run that this process does not follow and return its id.
 *
 * The process spawned here records the start (`runStart`) and hands it to a detached
 * `trigger execute` owner, then exits 0 with `--no-follow`. A caller therefore gets a run id
 * and no owner handle, which is why the boot waits on these runs pass no `owner` — see
 * `waitForRunBoot`.
 */
async function launchDetached(fixture: Fixture, workflow: string): Promise<{ runId: string }> {
  await registerProject(fixture);
  return startDetached(fixture, workflow);
}

/** `launchDetached` in a fixture whose project is already registered. */
async function startDetached(
  fixture: Fixture,
  workflow: string,
  item?: string
): Promise<{ runId: string }> {
  const { exitCode, stdout, stderr } = await runCli(fixture, [
    ...startArgs(workflow, item),
    ...['--no-follow', '--json'],
  ]);
  if (exitCode !== 0) throw new Error(`Start failed: ${stderr || stdout}`);
  const ack = JSON.parse(stdout.trim()) as { runId?: unknown };
  if (typeof ack.runId !== 'string') throw new Error(`start carried no run id: ${stdout}`);
  activeRunIds.add(ack.runId);
  return { runId: ack.runId };
}

/** The status of one run, read straight from the database file. */
function readRunStatus(archonHome: string, runId: string): string | undefined {
  if (!existsSync(archonDbPath(archonHome))) return undefined;
  return readArchonDb(archonHome, database => {
    try {
      return database
        .query<{ status: string }, [string]>(
          `SELECT status FROM remote_agent_workflow_runs
         WHERE id = ?`
        )
        .get(runId)?.status;
    } catch (error) {
      // This helper is polled while the detached owner may be committing the pause.
      // A transient lock means the status is not readable yet; waitFor will try again.
      if (
        typeof error === 'object' &&
        error !== null &&
        'code' in error &&
        error.code === 'SQLITE_BUSY'
      ) {
        return undefined;
      }
      throw error;
    }
  });
}

/** The id of the latest run of `workflowName`, read straight from the database file. */
function readRunId(archonHome: string, workflowName: string): string | undefined {
  if (!existsSync(archonDbPath(archonHome))) return undefined;
  return readArchonDb(archonHome, database => {
    return database
      .query<{ id: string }, [string]>(
        'SELECT id FROM remote_agent_workflow_runs WHERE workflow_name = ? ORDER BY started_at DESC LIMIT 1'
      )
      .get(workflowName)?.id;
  });
}

function readEventWait(
  archonHome: string,
  runId: string
): Extract<WorkflowWaitContext, { kind: 'event' }> | undefined {
  return readArchonDb(archonHome, database => {
    const row = database
      .query<{ metadata: string }, [string]>(
        "SELECT metadata FROM remote_agent_workflow_runs WHERE id = ? AND status = 'paused'"
      )
      .get(runId);
    if (!row) return undefined;
    const metadata = JSON.parse(row.metadata) as { wait?: unknown };
    const wait = workflowWaitContextSchema.parse(metadata.wait);
    return wait.kind === 'event' ? wait : undefined;
  });
}

function countNodeCompletions(archonHome: string, runId: string, nodeId: string): number {
  return readArchonDb(archonHome, database => {
    return (
      database
        .query<{ count: number }, [string, string]>(
          `SELECT COUNT(*) AS count FROM remote_agent_workflow_events
         WHERE workflow_run_id = ? AND step_name = ? AND event_type = 'node_completed'`
        )
        .get(runId, nodeId)?.count ?? 0
    );
  });
}

/**
 * One node's persisted completion output, read straight from the events table.
 *
 * A wait node's fixed `{ status, waited_ms }` contract is the engine's own record of
 * what happened, so it proves more than wall-clock timing: `waited_ms` shows the
 * deadline was genuinely waited instead of short-circuited, and `status` distinguishes
 * a satisfied wait from an expired one.
 *
 * Every caller polls this through `waitFor` below, whose own catch is the documented
 * home for tolerating a transient SQLite error (schema not yet applied, a commit still
 * settling, a lock the owner still holds) — see its docstring. Swallowing errors here
 * too used to erase that evidence: `waitFor` resets `lastError` on any return, even
 * `undefined`, so a real bug read exactly like "not ready yet," and a timeout reported
 * nothing about why (#3499).
 */
function readNodeCompletedOutput(
  archonHome: string,
  runId: string,
  nodeId: string
): Record<string, unknown> | undefined {
  if (!existsSync(archonDbPath(archonHome))) return undefined;
  return readArchonDb(archonHome, database => {
    const row = database
      .query<{ data: string }, [string, string]>(
        `SELECT data FROM remote_agent_workflow_events
         WHERE workflow_run_id = ? AND step_name = ? AND event_type = 'node_completed'
         ORDER BY created_at DESC LIMIT 1`
      )
      .get(runId, nodeId);
    if (!row) return undefined;
    const data = JSON.parse(row.data) as { structured_output?: unknown; node_output?: unknown };
    const output = data.structured_output ?? data.node_output;
    const parsed = typeof output === 'string' ? (JSON.parse(output) as unknown) : output;
    if (typeof parsed !== 'object' || parsed === null) return undefined;
    return parsed as Record<string, unknown>;
  });
}

/**
 * Poll `read` until it produces a value, naming `what` if it never does.
 *
 * The catch is load bearing, not defensive: an owner process creates `archon.db`
 * BEFORE it applies the schema, so a reader that opens the file inside that window
 * gets `SQLiteError: no such table` out of `prepare()` — a throw, not an empty
 * result. Windows widens the same window to `disk I/O error` while a commit settles
 * (#2306). `workflow-terminal-event.integration.spec.ts` catches for exactly this
 * reason; a bare loop here would surface a startup race as a test failure.
 *
 * `timeoutMs` has no default on purpose. It used to default to 30 s, and the sites
 * waiting on one condition — a run booting — split into one that named a deadline and
 * two that inherited it silently, so nothing moved them together when 30 s turned out
 * to be wrong on Windows (#3288). Every caller states its own; the boot ones state it
 * through `waitForRunBoot` below.
 */
async function waitFor<T>(
  what: string,
  read: () => T | undefined | Promise<T | undefined>,
  timeoutMs: number
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let lastError: unknown;
  while (Date.now() < deadline) {
    try {
      const value = await read();
      lastError = undefined;
      if (value !== undefined) return value;
    } catch (error) {
      lastError = error;
    }
    await Bun.sleep(50);
  }
  const detail = lastError instanceof Error ? `: ${lastError.message}` : '';
  throw new Error(`Timed out waiting for ${what}${detail}`);
}

/**
 * How long a run launched in another process may take to boot far enough to be
 * observable: to apply the schema and write its row, and to reach `running`.
 *
 * This is a SETUP deadline and not a test budget. Every site that uses it is waiting
 * for the fixture to exist so the contract can begin; the contract's own deadline is
 * the `--timeout` handed to `startWait`, which none of this moves. #2924's standing
 * rule against fixing a Windows failure with a budget bump is intact — the `}, N)`
 * budgets below are untouched, and they were never what expired.
 *
 * 30 s was the old value and it was too small: on Windows CI this poll spent all of it
 * and gave up reporting `no such table: remote_agent_workflow_runs`, so the launcher
 * had created `archon.db` and had not yet applied the schema (#3288).
 *
 * The value has to clear the boots that runner completes when it is healthy by enough
 * that missing it means stuck rather than slow, and stay under the `}, N)` budgets so a
 * stall surfaces as `Timed out waiting for …` carrying what the wait knows, rather than
 * as Bun cutting the test off with nothing to read. #3288 holds the boot times it was
 * picked against. Those are one reading of one runner, and the margin over the slowest
 * healthy sample in that reading is real but not generous — which is what the `[boot]`
 * line below is for: the next Windows run reports a number instead of leaving the next
 * person to infer one.
 */
const RUN_BOOT_DEADLINE_MS = 90_000;

/**
 * Wait for a run launched in another process to boot, recording how long it took.
 *
 * The duration is why this exists rather than three calls naming the constant. Raising
 * a deadline without a signal only makes a stall take longer to appear; a boot creeping
 * toward the ceiling should be a number climbing in the CI transcript, visible before
 * it fails again. One line per boot, and none on the failure path — `waitFor` already
 * reports that one.
 *
 * A detached owner that dies after its ack spends this deadline and reports the plain
 * timeout: slower, never a false pass. Its launcher exits 0 by design and hands back no
 * owner handle to watch.
 */
async function waitForRunBoot<T>(
  what: string,
  read: () => T | undefined | Promise<T | undefined>
): Promise<T> {
  const startedAt = Date.now();
  const value = await waitFor(what, read, RUN_BOOT_DEADLINE_MS);
  const elapsed = Date.now() - startedAt;
  console.log(`[boot] ${what}: ${String(elapsed)}ms of ${String(RUN_BOOT_DEADLINE_MS)}ms`);
  return value;
}

/** Run a control command from this process, the third party to the owner and the waiter. */
async function control(
  fixture: Fixture,
  command: Parameters<typeof captureWorkflowCommand>[1]
): Promise<void> {
  const result = await captureWorkflowCommand(fixture.archonHome, command);
  if (result.status !== 0) throw new Error(result.output);
}

const HOLD =
  'name: wait-slow\ndescription: Long detached fixture.\n' +
  'nodes:\n  - id: hold\n    bash: "sleep 60; echo done"\n';
const ONE_AT_A_TIME =
  'name: wait-slot\ndescription: Short run that holds the only slot.\nresource: wait-slot\n' +
  'nodes:\n  - id: hold\n    bash: "sleep 4; echo done"\n';
const SIGNALED_EVENT_WAIT =
  'name: wait-signaled\ndescription: Signal under a sleeping detached owner.\n' +
  'nodes:\n' +
  '  - id: checks\n    wait:\n      event: checks.complete\n      deadline_ms: 120000\n' +
  '  - id: finish\n    depends_on: [checks]\n    bash: "echo done"\n';
const ATTENTION_GATE =
  'name: wait-gate\ndescription: Detached run that pauses for the operator.\n' +
  'nodes:\n' +
  '  - id: gate\n    wait:\n      attention: "Resume me."\n' +
  '  - id: finish\n    depends_on: [gate]\n    bash: "echo done"\n';

describe('archon workflow wait against a detached run', () => {
  // A cancelled run stands for every terminal status: the wake path is the same, and that
  // a failed or cancelled run is still a successful (exit 0) wait is workflow-wait.test.ts's.
  test('wakes on a cancelled run stopped from a third process', async () => {
    // `cancelled` is the transition that never arrives on its own — someone else
    // causes it, in another process, which is exactly the shape a waiting host
    // cannot observe without this command.
    const fixture = makeFixture('archon-wait-cancel-', { 'wait-slow': HOLD });
    const { runId } = await launchDetached(fixture, 'wait-slow');

    // `cancel` stops LIVE work: it refuses a run that is still 'pending' outright, and
    // the tree it terminates has to exist. The forked owner starts its control endpoint
    // before it executes anything, so the row reaching 'running' is one observation
    // that covers both. Guessing 1.5s here instead is what failed on Windows — as
    // "Cannot actively cancel run with status 'pending'" and as a taskkill walking a
    // tree that was still spawning (#2982).
    await waitForRunBoot('the detached owner to start running', () =>
      readRunStatus(fixture.archonHome, runId) === 'running' ? true : undefined
    );

    const waiter = startWait(fixture, runId, 90);
    // The wait announces itself once it has read the row and found nothing to report,
    // so cancelling after this line is a WAKE and not a durable read of an
    // already-cancelled row. The status it announces is the proof it attached to a run
    // that was still live.
    expect(await waiter.attached()).toEqual({ observedStatus: 'running' });

    await control(fixture, async host => {
      expect(
        await operatorOperationCommand(host, 'runCancel', { run: runId }, false, process.env)
      ).toBe(0);
    });
    const settled = await waiter.settled();
    activeRunIds.delete(runId);

    expectWaitExit(settled, 0);
    expect(settled.payload).toMatchObject({
      ok: true,
      action: 'wait',
      runId,
      result: 'attention',
      attention: { kind: 'terminal', runId, status: 'cancelled' },
    });
  }, 120_000);

  // With no deadline, only the open wait keeps this process alive: at admission the run has no
  // executor to connect to yet. A process that ended there would exit 0 with an empty stdout.
  test('waits on a queued start until its run ends, without a timeout', async () => {
    const fixture = makeFixture('archon-wait-queued-', { 'wait-slot': ONE_AT_A_TIME });
    const holder = await launchDetached(fixture, 'wait-slot');
    const { runId } = await startDetached(fixture, 'wait-slot');

    const waiter = startWait(fixture, runId);
    expect(await waiter.attached()).toEqual({ observedStatus: 'queued' });

    const settled = await waiter.settled();
    activeRunIds.delete(holder.runId);
    activeRunIds.delete(runId);
    expectWaitExit(settled, 0);
    expect(settled.payload).toMatchObject({
      result: 'attention',
      attention: { kind: 'terminal', runId, status: 'completed' },
    });
  }, 90_000);

  // While its start is queued nothing but the item wait's own timer keeps the process alive.
  test("waits on an item's queued start until its run ends, without a timeout", async () => {
    const fixture = makeFixture('archon-wait-item-queued-', { 'wait-slot': ONE_AT_A_TIME });
    const holder = await launchDetached(fixture, 'wait-slot');
    const { runId } = await startDetached(fixture, 'wait-slot', 'demo-2');

    const waiter = startWait(fixture, { item: 'demo-2' });
    expect(await waiter.attached()).toEqual({ observedStatus: 'queued' });

    const settled = await waiter.settled();
    activeRunIds.delete(holder.runId);
    activeRunIds.delete(runId);
    expectWaitExit(settled, 0);
    expect(settled.payload).toMatchObject({
      item: 'demo-2',
      results: [
        { result: 'attention', attention: { kind: 'terminal', runId, status: 'completed' } },
      ],
    });
  }, 90_000);

  test('reports owner_lost after abrupt process death and leaves lifecycle operator-owned', async () => {
    if (process.platform === 'win32') return;
    const fixture = makeFixture('archon-wait-owner-lost-', { 'wait-slow': HOLD });
    const { runId } = await launchDetached(fixture, 'wait-slow');
    await waitForRunBoot('the detached owner to start running', () =>
      readRunStatus(fixture.archonHome, runId) === 'running' ? true : undefined
    );

    const waiter = startWait(fixture, runId, 60);
    expect(await waiter.attached()).toEqual({ observedStatus: 'running' });

    // Acquire only long enough to learn the exact owner PID. Do not commit the
    // cancellation handoff: SIGKILL models the external death this result detects.
    const lease = await requestRunLiveOwnerStop(runId);
    const ownerPid = lease.pid;
    lease.release();
    process.kill(-ownerPid, 'SIGKILL');

    const settled = await waiter.settled();
    expectWaitExit(settled, 0);
    expect(settled.payload).toEqual({
      ok: true,
      action: 'wait',
      runId,
      result: 'owner_lost',
      observedStatus: 'running',
    });
    expect(readRunStatus(fixture.archonHome, runId)).toBe('running');

    await control(fixture, async host => {
      expect(
        await operatorOperationCommand(host, 'runAbandon', { run: runId }, false, process.env)
      ).toBe(0);
    });
    expect(readRunStatus(fixture.archonHome, runId)).toBe('cancelled');
    activeRunIds.delete(runId);
  }, 120_000);

  /**
   * #3312: with no `archon serve` anywhere, a run's durable wait still ends. The executor
   * leaves the run paused at its event wait; the `workflow run` following it notices the
   * signal and starts a wake pass. A signal arrives two ways: recorded in the store directly,
   * and through the operator's `workflow signal --ref`. Either way the run completes once and
   * the follower exits 0. The waiter attached to the recorded run at its pause must return at
   * the run's terminal, not at the wait. The two runs use separate homes and park
   * concurrently; only the in-process deliveries are serial.
   */
  test('a followed run resumes on a recorded or CLI event signal once, and the wait returns at the terminal', async () => {
    // allSettled, not all: a failing branch must not start cleanup while the other branch
    // can still start its run.
    const parked = await Promise.allSettled(
      (['recorded', 'cli'] as const).map(async delivery => {
        const fixture = makeFixture(
          `archon-wait-signal-${delivery}-`,
          { 'wait-signaled': SIGNALED_EVENT_WAIT },
          { env: { DATABASE_URL: '' } }
        );
        await registerProject(fixture);
        const follower = Bun.spawn([process.execPath, CLI_PATH, ...startArgs('wait-signaled')], {
          cwd: fixture.projectRoot,
          env: { ...process.env, ...NOT_A_NODE, ...fixture.env, ARCHON_HOME: fixture.archonHome },
          stdout: 'pipe',
          stderr: 'pipe',
        });
        followers.push(follower);
        const runId = await waitFor(
          'the run row',
          () => readRunId(fixture.archonHome, 'wait-signaled'),
          30_000
        );
        activeRunIds.add(runId);
        const wait = await waitFor(
          'the event-wait run to park',
          () => readEventWait(fixture.archonHome, runId),
          30_000
        );
        await waitFor(
          'the paused executor to release its execution endpoint',
          async () => ((await probeRunOwner(runId)) === 'answers' ? undefined : true),
          10_000
        );
        expect(follower.exitCode).toBeNull();
        return { delivery, fixture, runId, follower, wait };
      })
    );
    const [recorded, sent] = parked.map(branch => {
      if (branch.status === 'rejected') throw branch.reason;
      return branch.value;
    });
    if (!recorded || !sent) throw new Error('Expected two parked runs');

    // Attached at the pause, so a wait that returned at the wait node would carry its own
    // kind, not the run's terminal transition.
    const waiter = startWait(recorded.fixture, recorded.runId, 30);
    expect(await waiter.attached()).toEqual({ observedStatus: 'paused' });

    let signaled: unknown;
    const written = await captureCommand({ ARCHON_HOME: recorded.fixture.archonHome }, async () => {
      signaled = await signalWorkflowWait(recorded.runId, recorded.wait);
    });
    expect(written.status, written.output).toBe(0);
    expect(signaled).toEqual({ signaled: true });

    await control(sent.fixture, async host => {
      expect(
        await operatorOperationCommand(
          host,
          'waitSignal',
          { ref: `${sent.runId}:${sent.wait.pauseId}` },
          true,
          process.env
        )
      ).toBe(0);
    });

    const settled = await waiter.settled();
    expectWaitExit(settled, 0);
    expect(settled.payload).toMatchObject({
      result: 'attention',
      attention: { kind: 'terminal', runId: recorded.runId, status: 'completed' },
    });
    for (const { delivery, fixture, runId, follower, wait } of [recorded, sent]) {
      const [exitCode, stdout, stderr] = await Promise.all([
        follower.exited,
        new Response(follower.stdout).text(),
        new Response(follower.stderr).text(),
      ]);
      if (exitCode !== 0)
        throw new Error(
          `the ${delivery} branch's follower exited ${String(exitCode)}, expected 0: ${stderr || stdout}`
        );
      expect(readRunStatus(fixture.archonHome, runId)).toBe('completed');
      expect(Date.now()).toBeLessThan(Date.parse(wait.resumeAt));
      expect(readNodeCompletedOutput(fixture.archonHome, runId, 'checks')).toMatchObject({
        status: 'satisfied',
        event: 'checks.complete',
      });
      activeRunIds.delete(runId);
      expect(countNodeCompletions(fixture.archonHome, runId, 'finish')).toBe(1);
    }
  }, 90_000);

  /**
   * #7638: `workflow wait` can report a detached run's pause before its owner has released
   * the run's endpoint. A `workflow resume` in that window meets the held endpoint. Nothing
   * tells an owner that is exiting after its pause from one executing the run, so the resume
   * must say the run was not continued and exit non-zero, never exit 0 with the run paused.
   * This process holds the endpoint the way the paused owner does in that window.
   */
  test('a resume that meets a held endpoint on a paused run exits non-zero, then continues once released', async () => {
    const fixture = makeFixture('archon-wait-held-', { 'wait-gate': ATTENTION_GATE });
    const { runId } = await launchDetached(fixture, 'wait-gate');
    await waitForRunBoot('the detached run to pause', () =>
      readRunStatus(fixture.archonHome, runId) === 'paused' ? true : undefined
    );
    await waitFor(
      'the paused owner to release its endpoint',
      async () => ((await probeRunOwner(runId)) === 'answers' ? undefined : true),
      10_000
    );

    const resumeArgs = ['workflow', 'resume', '--run', runId, '--json'];
    const holder = await startRunLiveOwner(runId);
    let refused: Awaited<ReturnType<typeof runCli>>;
    try {
      refused = await runCli(fixture, resumeArgs);
    } finally {
      await holder.close();
    }
    expect(refused.exitCode, refused.stderr).not.toBe(0);
    expect(JSON.parse(refused.stdout.trim())).toMatchObject({
      ok: false,
      refusal: { code: 'live_owner', message: expect.stringContaining('was not continued') },
    });
    expect(readRunStatus(fixture.archonHome, runId)).toBe('paused');

    const resumed = await runCli(fixture, resumeArgs);
    expect(resumed.exitCode, resumed.stderr || resumed.stdout).toBe(0);
    await waitFor(
      'the resumed run to complete',
      () => (readRunStatus(fixture.archonHome, runId) === 'completed' ? true : undefined),
      60_000
    );
    activeRunIds.delete(runId);
  }, 120_000);
});
