// @archon-test-isolated
/**
 * `archon workflow wait <run-id>` against a REAL detached run, in a second process.
 *
 * This is #2745's regression boundary: the launching command returns, a separate
 * process waits on the run id it was handed, and that wait — not a `workflow get`
 * loop — is what learns the outcome. Every case here runs `wait` as its own OS
 * process against a real SQLite database, so a wake that only works in-process
 * would fail here. The detached owner and the waiter are the only processes; the
 * third party that cancels, abandons or signals the run is this test process.
 *
 * What does not need a second process (a wait after resume, sequential and expiring
 * durable waits, an attention wait releasing its owner) is proven in
 * workflow-wait-in-process.integration.spec.ts.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { removeTempTree } from '@archon/paths/test-utils';
import { probeRunOwner, requestRunLiveOwnerStop } from '@archon/core/services/run-live-owner';
import { requestDetachedRunStop } from '@archon/core/services/run-owner-stop';
import { signalWorkflowWait } from '@archon/core/db/workflows';
import { captureCommand, captureWorkflowCommand } from '../test-support/command';
import { operatorOperationCommand } from './operator-operations';
import { workflowContinuationCommand } from './workflow-continuations';
import { detachedRunLogPath } from './workflow-detach';
import {
  workflowWaitContextSchema,
  type WorkflowWaitContext,
} from '@archon/workflows/schemas/workflow-run';
import { DETACHED_RUN_OWNER_ENV } from '../utils/detached-run-control';

const cleanupPaths: string[] = [];
const activeRunIds = new Set<string>();
const observedDetachedOwners = new Set<number>();

// One explicit hook, not `trackTempRoots()`: a still-running owner has to be stopped
// before its tree can go, and two hooks would leave registration order as the only
// thing keeping that correct.
afterEach(async () => {
  for (const pid of observedDetachedOwners) {
    try {
      process.kill(pid, 'SIGKILL');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
    }
    await waitFor(
      `detached owner ${String(pid)} to stop before fixture cleanup`,
      () => {
        try {
          process.kill(pid, 0);
          return undefined;
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'ESRCH') return true;
          throw error;
        }
      },
      5_000
    );
  }
  observedDetachedOwners.clear();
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
    env: { ...process.env, ...fixture.env, ARCHON_HOME: fixture.archonHome },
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

/** Start `workflow wait` as its own process without awaiting it. */
function startWait(fixture: Fixture, runId: string, timeoutSeconds: number): PendingWait {
  const child = Bun.spawn(
    [
      process.execPath,
      CLI_PATH,
      'workflow',
      'wait',
      runId,
      '--json',
      '--timeout',
      String(timeoutSeconds),
    ],
    {
      cwd: fixture.projectRoot,
      env: { ...process.env, ...fixture.env, ARCHON_HOME: fixture.archonHome },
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

/**
 * Launch a detached run and return the id its ack carried (#2872).
 *
 * The process spawned here is the launcher, not the run's owner: it forks the owner
 * into its own process group, waits a fixed startup window, acks, and exits 0. A
 * caller therefore gets a run id and no owner handle, which is why the boot waits on
 * these runs pass no `owner` — see `waitForRunBoot`. The one failure this does cover
 * is a child that dies inside that startup window: the launcher exits non-zero and
 * the throw below carries its output.
 */
async function launchDetached(
  fixture: Fixture,
  workflow: string
): Promise<{ runId: string; conversationId: string }> {
  const conversationId = `wait-${workflow}-${crypto.randomUUID()}`;
  const { exitCode, stdout, stderr } = await runCli(fixture, [
    'workflow',
    'run',
    workflow,
    'run-attention wait integration',
    '--folder',
    '--detach',
    '--json',
    '--conversation-id',
    conversationId,
  ]);
  if (exitCode !== 0) throw new Error(`Detached launcher failed: ${stderr || stdout}`);
  const ack = JSON.parse(stdout.trim()) as { runId?: unknown };
  if (typeof ack.runId !== 'string') throw new Error(`ack carried no run id: ${stdout}`);
  activeRunIds.add(ack.runId);
  return { runId: ack.runId, conversationId };
}

/**
 * Read-only handle for inspecting the database while the detached owner process may be
 * writing. Without `busy_timeout` a read that lands mid-write throws SQLITE_BUSY at once.
 */
function openReadOnly(databasePath: string): Database {
  const database = new Database(databasePath, { readonly: true });
  database.run('PRAGMA busy_timeout = 5000');
  return database;
}

/** The status of one run, read straight from the database file. */
function readRunStatus(archonHome: string, runId: string): string | undefined {
  const databasePath = join(archonHome, 'archon.db');
  if (!existsSync(databasePath)) return undefined;
  const database = openReadOnly(databasePath);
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
  } finally {
    database.close();
  }
}

function readEventWait(
  archonHome: string,
  runId: string
): Extract<WorkflowWaitContext, { kind: 'event' }> | undefined {
  const database = openReadOnly(join(archonHome, 'archon.db'));
  try {
    const row = database
      .query<{ metadata: string }, [string]>(
        "SELECT metadata FROM remote_agent_workflow_runs WHERE id = ? AND status = 'paused'"
      )
      .get(runId);
    if (!row) return undefined;
    const metadata = JSON.parse(row.metadata) as { wait?: unknown };
    const wait = workflowWaitContextSchema.parse(metadata.wait);
    return wait.kind === 'event' ? wait : undefined;
  } finally {
    database.close();
  }
}

function countNodeCompletions(archonHome: string, runId: string, nodeId: string): number {
  const database = openReadOnly(join(archonHome, 'archon.db'));
  try {
    return (
      database
        .query<{ count: number }, [string, string]>(
          `SELECT COUNT(*) AS count FROM remote_agent_workflow_events
         WHERE workflow_run_id = ? AND step_name = ? AND event_type = 'node_completed'`
        )
        .get(runId, nodeId)?.count ?? 0
    );
  } finally {
    database.close();
  }
}

function captureDetachedOwnerExit(fixture: Fixture): { startedPath: string; exitPath: string } {
  const startedPath = join(fixture.projectRoot, 'owner-started.json');
  const exitPath = join(fixture.projectRoot, 'owner-exit.json');
  const preloadPath = join(fixture.projectRoot, 'owner-exit.ts');
  // The launcher cannot await its detached child. A preload observes only that
  // child's real exit without changing the CLI's launch or continuation behavior.
  writeFileSync(
    preloadPath,
    `import { writeFileSync } from 'node:fs';
if (process.env[${JSON.stringify(DETACHED_RUN_OWNER_ENV)}] === '1') {
  writeFileSync(${JSON.stringify(startedPath)}, JSON.stringify({ pid: process.pid }));
  process.on('exit', code => writeFileSync(${JSON.stringify(exitPath)}, JSON.stringify({ code })));
}
`
  );
  writeFileSync(
    join(fixture.projectRoot, 'bunfig.toml'),
    `preload = [${JSON.stringify(preloadPath)}]\n`
  );
  return { startedPath, exitPath };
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
  const databasePath = join(archonHome, 'archon.db');
  if (!existsSync(databasePath)) return undefined;
  const database = openReadOnly(databasePath);
  try {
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
  } finally {
    database.close();
  }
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
const SIGNALED_EVENT_WAIT =
  'name: wait-signaled\ndescription: Signal under a sleeping detached owner.\n' +
  'nodes:\n' +
  '  - id: checks\n    wait:\n      event: checks.complete\n      deadline_ms: 120000\n' +
  '  - id: finish\n    depends_on: [checks]\n    bash: "echo done"\n';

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
        await operatorOperationCommand(host, 'run_cancel', { run: runId }, false, process.env)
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
        await operatorOperationCommand(host, 'run_abandon', { run: runId }, false, process.env)
      ).toBe(0);
    });
    expect(readRunStatus(fixture.archonHome, runId)).toBe('cancelled');
    activeRunIds.delete(runId);
  }, 120_000);

  /**
   * #3312: with no `archon serve` anywhere, the process that owns a run enforces its own
   * durable wait. A signal reaches the owner sleeping in another process two ways: only
   * recorded in the store, which the owner must notice itself, and through
   * `workflow signal`, which admits the run while the owner still sleeps. Either way the
   * run completes once and the owner exits cleanly. The waiter attached to the recorded
   * run at its pause must return at the run's terminal, not at the wait. The two runs
   * use separate homes and park concurrently; only the in-process deliveries are serial.
   */
  test('a sleeping owner resumes a recorded or CLI event signal once, and the wait returns at the terminal', async () => {
    // allSettled, not all: a failing branch must not start cleanup while the other branch
    // can still launch or register its owner.
    const parked = await Promise.allSettled(
      (['recorded', 'cli'] as const).map(async delivery => {
        const fixture = makeFixture(
          `archon-wait-signal-${delivery}-`,
          { 'wait-signaled': SIGNALED_EVENT_WAIT },
          { env: { DATABASE_URL: '' } }
        );
        const { startedPath, exitPath } = captureDetachedOwnerExit(fixture);
        const { runId, conversationId } = await launchDetached(fixture, 'wait-signaled');
        const owner = await waitFor(
          'the detached owner to start',
          () =>
            existsSync(startedPath)
              ? (JSON.parse(readFileSync(startedPath, 'utf8')) as { pid: number })
              : undefined,
          30_000
        );
        observedDetachedOwners.add(owner.pid);
        const wait = await waitFor(
          'the event-wait run to park',
          () => readEventWait(fixture.archonHome, runId),
          30_000
        );
        await waitFor(
          'the paused owner to release its execution endpoint',
          async () => ((await probeRunOwner(runId)) === 'answers' ? undefined : true),
          10_000
        );
        expect(existsSync(exitPath)).toBe(false);
        process.kill(owner.pid, 0);
        return { delivery, fixture, exitPath, runId, conversationId, owner, wait };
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
        await workflowContinuationCommand(host, 'signal', [sent.runId], {
          event: sent.wait.event,
          occurrence: sent.wait.pauseId,
        })
      ).toBe(0);
    });

    const settled = await waiter.settled();
    expectWaitExit(settled, 0);
    expect(settled.payload).toMatchObject({
      result: 'attention',
      attention: { kind: 'terminal', runId: recorded.runId, status: 'completed' },
    });
    await waitFor(
      'the CLI-signaled run to complete',
      () => (readRunStatus(sent.fixture.archonHome, sent.runId) === 'completed' ? true : undefined),
      20_000
    );
    for (const { delivery, fixture, exitPath, runId, conversationId, owner, wait } of [
      recorded,
      sent,
    ]) {
      expect(Date.now()).toBeLessThan(Date.parse(wait.resumeAt));
      expect(readNodeCompletedOutput(fixture.archonHome, runId, 'checks')).toMatchObject({
        status: 'satisfied',
        event: 'checks.complete',
      });
      const exit = await waitFor(
        'the detached owner to exit',
        () =>
          existsSync(exitPath)
            ? (JSON.parse(readFileSync(exitPath, 'utf8')) as { code: number })
            : undefined,
        15_000
      );
      observedDetachedOwners.delete(owner.pid);
      // The owner's run log records how it left, so a non-zero exit names its own cause.
      if (exit.code !== 0) {
        const logPath = detachedRunLogPath(fixture.archonHome, conversationId);
        throw new Error(
          `the ${delivery} branch's detached owner exited ${String(exit.code)}, expected 0 — run log:\n` +
            (existsSync(logPath) ? readFileSync(logPath, 'utf8') : '(missing)')
        );
      }
      activeRunIds.delete(runId);
      expect(countNodeCompletions(fixture.archonHome, runId, 'finish')).toBe(1);
    }
  }, 90_000);
});
