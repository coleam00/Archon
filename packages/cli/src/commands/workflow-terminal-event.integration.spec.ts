// @archon-test-isolated
// @archon-test-scheduled
// Scheduled: every case is a real detached executor process, its subject, past the 10 s budget.
import { terminalRecordSchema } from '@archon/workflows/schemas/terminal-record';
import { afterEach, describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { canonicalPath } from '@archon/paths/canonical-path';
import { removeTempTree } from '@archon/paths/test-utils';
import { probeRunOwner } from '@archon/core/services/run-live-owner';
import { requestDetachedRunStop } from '@archon/core/services/run-owner-stop';

const cleanupPaths: string[] = [];
const activeRunIds = new Set<string>();

// Deliberately one explicit hook rather than `trackTempRoots()` from the same module:
// a still-running owner has to be stopped before its tree can be removed, and splitting
// that into two `afterEach` hooks would leave the order they were registered in as the
// only thing keeping it correct.
afterEach(async () => {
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

/**
 * How long the detached workflow's observable state may take to catch up with what the
 * fixture was launched to do: write its run row, record its checkout, release the control
 * endpoint, and commit the terminal status and event.
 *
 * This was the default on `waitFor`. Every site below waits on the same detached run, so
 * one window covers them; naming it and removing the default means a wait with a
 * different need has to state its own deadline instead of inheriting this one.
 */
const DETACHED_RUN_DEADLINE_MS = 15_000;

/** Read-only handle that waits out a lock held by a live writer instead of throwing SQLITE_BUSY. */
function openReadOnly(databasePath: string): Database {
  const database = new Database(databasePath, { readonly: true });
  database.run('PRAGMA busy_timeout = 5000');
  return database;
}

async function waitFor<T>(
  read: () => T | undefined | Promise<T | undefined>,
  timeoutMs: number
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let lastError: unknown;
  while (Date.now() < deadline) {
    try {
      const value = await read();
      if (value !== undefined) return value;
    } catch (error) {
      lastError = error;
    }
    await Bun.sleep(25);
  }
  const detail = lastError instanceof Error ? `: ${lastError.message}` : '';
  throw new Error(`Timed out waiting for detached workflow${detail}`);
}

/** Wait for the detached workflow under test to reach the state `read` describes. */
async function waitForDetachedRun<T>(
  read: () => T | undefined | Promise<T | undefined>
): Promise<T> {
  return waitFor(read, DETACHED_RUN_DEADLINE_MS);
}

function readRun(
  databasePath: string,
  workflowName: string
): { id: string; status: string } | undefined {
  if (!existsSync(databasePath)) return undefined;
  const database = openReadOnly(databasePath);
  try {
    return (
      database
        .query<{ id: string; status: string }, [string]>(
          `SELECT id, status FROM remote_agent_workflow_runs
         WHERE workflow_name = ? ORDER BY started_at DESC LIMIT 1`
        )
        .get(workflowName) ?? undefined
    );
  } finally {
    database.close();
  }
}

/** The run row named by an ack, without waiting for it to appear (#2872). */
function readRunById(
  databasePath: string,
  runId: string
): { id: string; status: string; working_path: string | null } | undefined {
  if (!existsSync(databasePath)) return undefined;
  const database = openReadOnly(databasePath);
  try {
    return (
      database
        .query<{ id: string; status: string; working_path: string | null }, [string]>(
          'SELECT id, status, working_path FROM remote_agent_workflow_runs WHERE id = ?'
        )
        .get(runId) ?? undefined
    );
  } finally {
    database.close();
  }
}

function readTerminalEvents(
  databasePath: string,
  runId: string,
  eventType: string
): { data: string }[] {
  const database = openReadOnly(databasePath);
  try {
    return database
      .query<{ data: string }, [string, string]>(
        `SELECT data FROM remote_agent_workflow_events
         WHERE workflow_run_id = ? AND event_type = ? ORDER BY event_order`
      )
      .all(runId, eventType);
  } finally {
    database.close();
  }
}

/** One CLI process run from `cwd` against the scratch home, to its exit. */
async function runCli(cliPath: string, cwd: string, archonHome: string, args: string[]) {
  const child = Bun.spawn([process.execPath, cliPath, ...args], {
    cwd,
    env: { ...process.env, ARCHON_HOME: archonHome },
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

describe('detached workflow terminal database events', () => {
  test('persists one matching event before successful and failed owners exit', async () => {
    const fixtureRoot = realpathSync(mkdtempSync(join(tmpdir(), 'archon-terminal-event-')));
    cleanupPaths.push(fixtureRoot);
    const archonHome = join(fixtureRoot, 'home');
    const projectRoot = join(fixtureRoot, 'project');
    const workflowsDir = join(projectRoot, '.archon', 'workflows');
    mkdirSync(workflowsDir, { recursive: true });
    writeFileSync(
      join(workflowsDir, 'terminal-success.yaml'),
      'name: terminal-success\ndescription: Detached terminal success fixture.\nnodes:\n  - id: finish\n    bash: "echo done"\n'
    );
    writeFileSync(
      join(workflowsDir, 'terminal-failure.yaml'),
      `name: terminal-failure
description: Discoveries survive failure before reporting.
returns: discover
nodes:
  - id: discover
    bash: |
      mkdir -p "$ARTIFACTS_DIR/discoveries"
      echo finding > "$ARTIFACTS_DIR/discoveries/finding.md"
      echo '{"found":true}'
    output_format:
      type: object
      properties:
        found: { type: boolean }
      required: [found]
  - id: fail
    depends_on: [discover]
    bash: "echo failed >&2; exit 42"
  - id: report
    depends_on: [fail]
    bash: "echo should-not-run"
`
    );

    const cliPath = resolve(import.meta.dir, '..', 'cli.ts');
    const databasePath = join(archonHome, 'archon.db');
    const cases = [
      { workflow: 'terminal-success', status: 'completed', event: 'workflow_completed' },
      { workflow: 'terminal-failure', status: 'failed', event: 'workflow_failed' },
    ] as const;

    const cli = (args: string[]) => runCli(cliPath, projectRoot, archonHome, args);
    const added = await cli([
      'project',
      'add',
      '--path',
      projectRoot,
      '--folder',
      '--name',
      'terminal',
    ]);
    expect(added.exitCode, added.stderr || added.stdout).toBe(0);

    for (const fixture of cases) {
      const { exitCode, stdout, stderr } = await cli([
        ...['workflow', 'run', '--workflow', fixture.workflow, '--project', 'terminal'],
        ...['--message', 'terminal event integration', '--no-follow', '--json'],
      ]);
      expect(exitCode, stderr || stdout).toBe(0);
      const ack = JSON.parse(stdout.trim()) as { runId: string };
      expect(ack).toMatchObject({ ok: true, status: 'admitted' });
      expect(typeof ack.runId).toBe('string');
      // #2872: an admitted start means a queryable run. Admission wrote the row before the
      // executor was spawned, so the id it returned names a row NOW — no waiting.
      const ackRunId = ack.runId;
      expect(readRunById(databasePath, ackRunId)?.id).toBe(ackRunId);

      const created = await waitForDetachedRun(() => readRun(databasePath, fixture.workflow));
      activeRunIds.add(created.id);
      expect(created.id).toBe(ackRunId);
      // The executor fills in the checkout the start could not know at admission.
      // Canonicalize with the same function the CLI does (macOS's tmpdir is a
      // symlink; Windows CI's is an 8.3 short path), because the recorded
      // `working_path` is whatever that function returned — a different realpath
      // variant here disagrees with it on Windows (#2927).
      const resolvedProjectRoot = await canonicalPath(projectRoot);
      await waitForDetachedRun(() =>
        readRunById(databasePath, created.id)?.working_path === resolvedProjectRoot
          ? true
          : undefined
      );
      // `canConnect` is the owner's own probe. The copy that used to live here timed the
      // connect out after 250ms and reported a live endpoint as gone whenever CI starved
      // the loop past that. Returning from this wait is the assertion that the owner
      // released its endpoint; re-asserting the same reading on the next line could only
      // turn one such misread into a failure, which is how it failed on Windows.
      await waitForDetachedRun(async () =>
        (await probeRunOwner(created.id)) === 'answers' ? undefined : true
      );
      activeRunIds.delete(created.id);

      const terminal = await waitForDetachedRun(() => {
        const run = readRun(databasePath, fixture.workflow);
        return run?.status === fixture.status ? run : undefined;
      });
      expect(terminal.id).toBe(created.id);
      // Not a write-ordering gap: `completeWorkflowRun` and `failWorkflowRun` write the
      // status UPDATE and the event INSERT inside one `withTransaction`, so a reader can
      // never see the terminal status without the event. What retries here is the READ.
      // Opening a second readonly connection against a database that is still settling
      // that commit fails outright on Windows — `SQLiteError: disk I/O error` from
      // `prepare()`, not an empty result (#2306). So this waits out reader-side
      // contention, and the count stays exact: the event was committed atomically with
      // the status already observed above, and the owner's endpoint is unreachable, so
      // nothing can append a second row after the first read succeeds.
      const events = await waitForDetachedRun(() => {
        const rows = readTerminalEvents(databasePath, terminal.id, fixture.event);
        return rows.length > 0 ? rows : undefined;
      });
      expect(events).toHaveLength(1);
      const data = JSON.parse(events[0]?.data ?? '{}') as Record<string, unknown>;
      if (fixture.status === 'completed') expect(data.duration_ms).toBeNumber();
      else expect(data.error).toContain('fail');
      const record = terminalRecordSchema.parse(data.terminal_record);
      expect(record.status).toBe(fixture.status);
      expect(record.run_id).toBe(terminal.id);
      if (fixture.status === 'failed') {
        expect(record.first_failed_node).toBe('fail');
        expect(record.nodes).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              node_id: 'report',
              state: 'skipped',
              cause: expect.any(Object),
            }),
          ])
        );
        expect(record.returns).toEqual({
          availability: 'available',
          node_id: 'discover',
          value: { found: true },
        });
        expect(record.artifacts.files).toEqual(
          expect.arrayContaining([expect.objectContaining({ path: 'discoveries/finding.md' })])
        );
        if (!record.artifacts.root) throw new Error('Expected recorded artifact root');
        await removeTempTree(record.artifacts.root);
      }
      // The terminal row and event are already proved above. This final CLI read is
      // diagnostic and can overlap the same SQLite commit window as those direct
      // readers (#2306), including the folder-registration lookup at pre-dispatch.
      const result = await waitForDetachedRun(async () => {
        const detail = Bun.spawn(
          [process.execPath, cliPath, 'workflow', 'get', terminal.id, '--json'],
          {
            cwd: projectRoot,
            env: { ...process.env, ARCHON_HOME: archonHome },
            stdout: 'pipe',
            stderr: 'pipe',
          }
        );
        const [detailCode, detailOut, detailErr] = await Promise.all([
          detail.exited,
          new Response(detail.stdout).text(),
          new Response(detail.stderr).text(),
        ]);
        if (detailCode !== 0) throw new Error(`CLI get failed: ${detailErr || detailOut}`);
        return JSON.parse(detailOut.trim()) as { terminal_record: unknown };
      });
      expect(result.terminal_record).toEqual(record);
    }
  }, 40_000);
});

function createWorktreeFixture(workflows: { name: string; bash: string }[]): {
  repo: string;
  home: string;
  git: (...args: string[]) => string;
} {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'archon-detached-worktree-')));
  cleanupPaths.push(root);
  const home = join(root, 'home');
  const repo = join(root, 'repo');
  const origin = join(root, 'origin.git');
  mkdirSync(join(repo, '.archon', 'workflows'), { recursive: true });
  function git(...args: string[]): string {
    const result = Bun.spawnSync(['git', '-C', repo, ...args]);
    if (result.exitCode !== 0) throw new Error(result.stderr.toString());
    return result.stdout.toString().trim();
  }
  git('init', '-q', '--initial-branch=main');
  git('init', '-q', '--bare', origin);
  git('config', 'user.name', 'Test');
  git('config', 'user.email', 'test@example.com');
  git('remote', 'add', 'origin', origin);
  writeFileSync(join(repo, '.archon', 'config.yaml'), 'worktree:\n  baseBranch: main\n');
  for (const { name, bash } of workflows) {
    writeFileSync(
      join(repo, '.archon', 'workflows', `${name}.yaml`),
      `name: ${name}
description: Detached worktree ownership
nodes:
  - id: publish
    bash: ${JSON.stringify(bash)}
`
    );
  }
  git('add', '.');
  git('commit', '-qm', 'fixture');
  git('push', '-q', 'origin', 'main');
  return { repo, home, git };
}

async function completeDetachedWorktreeRun(
  fixture: { repo: string; home: string },
  name: string,
  branch?: string
) {
  const cli = async (args: string[]) => {
    const child = Bun.spawn([process.execPath, resolve(import.meta.dir, '..', 'cli.ts'), ...args], {
      cwd: fixture.repo,
      env: {
        ...process.env,
        ARCHON_HOME: fixture.home,
        DATABASE_URL: '',
        ARCHON_TELEMETRY_DISABLED: '1',
      },
      stdout: 'pipe',
      stderr: 'pipe',
    });
    const [code, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    expect(code, stderr + stdout).toBe(0);
    return stdout;
  };
  await cli(['project', 'add', '--path', fixture.repo, '--name', 'worktree']);
  const ack = JSON.parse(
    await cli([
      ...['workflow', 'run', '--workflow', name, '--project', 'worktree', '--no-follow', '--json'],
      ...(branch ? ['--branch', branch] : []),
    ])
  ) as { ok: boolean; status: string; runId: string | null };
  expect(ack).toMatchObject({ ok: true, status: 'admitted' });
  const runId = ack.runId;
  if (runId === null) throw new Error('Start admitted no run');
  activeRunIds.add(runId);
  const databasePath = join(fixture.home, 'archon.db');
  const run = await waitForDetachedRun(() => {
    const row = readRunById(databasePath, runId);
    if (row?.status === 'failed') throw new Error(`run ${runId} failed`);
    return row?.status === 'completed' ? row : undefined;
  });
  await waitForDetachedRun(async () =>
    (await probeRunOwner(run.id)) === 'answers' ? undefined : true
  );
  activeRunIds.delete(run.id);
  return { run, databasePath };
}

function readWorktreeEnvironments(databasePath: string) {
  const database = openReadOnly(databasePath);
  try {
    return database
      .query<{ branch_name: string; working_path: string; status: string }, []>(
        'SELECT branch_name, working_path, status FROM remote_agent_isolation_environments'
      )
      .all();
  } finally {
    database.close();
  }
}

describe('detached run worktree ownership', () => {
  test.each([undefined, 'operator-branch'])(
    'completes a clean pushed isolated run with branch %s',
    async branch => {
      const fixture = createWorktreeFixture([{ name: 'release', bash: 'git push origin HEAD' }]);
      const { run, databasePath } = await completeDetachedWorktreeRun(fixture, 'release', branch);
      const environments = readWorktreeEnvironments(databasePath);
      expect(environments).toHaveLength(1);
      const env = environments[0];
      expect(run.working_path).toBe(env.working_path);
      expect(fixture.git('ls-remote', 'origin', `refs/heads/${env.branch_name}`)).not.toBe('');
      expect(env.status).toBe(branch ? 'active' : 'destroyed');
      expect(existsSync(env.working_path)).toBe(branch !== undefined);
      expect(fixture.git('worktree', 'list', '--porcelain').split('worktree ')).toHaveLength(
        branch ? 3 : 2
      );
      // A named branch is the one the executor's worktree is on.
      if (branch) expect(env.branch_name).toBe(branch);
    },
    30_000
  );
});
