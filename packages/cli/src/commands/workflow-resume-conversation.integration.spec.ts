// @archon-test-isolated
/**
 * A resumed run keeps writing to its own conversation (#3328).
 *
 * The run row's `conversation_id` is the single record of which thread a run belongs
 * to, and it is written once at creation. An explicit resume that mints a fresh
 * conversation therefore does not move the run — it just sends the resumed segment
 * somewhere the run never references, and the run's own thread stops at the pause.
 *
 * Each run starts through `workflow run --no-follow`, executed in this process by the
 * in-process executor, against real SQLite. Detached handoffs keep the CLI process
 * boundary so the child's conversation routing stays under test.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import { findRepoRoot } from '@archon/git';
import { WORKTREE_REMOVAL_OWNER } from '@archon/isolation/types';
import { removeTempTree } from '@archon/paths/test-utils';
import { continueResumedRun } from './workflow-control';
import { registerLocalProject } from '@archon/core/handlers/register-local-project';
import { captureWorkflowCommand } from '../test-support/command';
import { route, runRoute } from '../test-support/cli-route';
import { settle } from '../test-support/in-process-executor';
import { requestDetachedRunStop } from '@archon/core/services/run-owner-stop';
import { startRunLiveOwner } from '@archon/core/services/run-live-owner';
import { readArchonDb, writeArchonDb } from '../test-support/archon-db';

const CLI_ENTRY = join(import.meta.dir, '..', 'cli.ts');
const cleanupPaths: string[] = [];
const detachedRunIds = new Set<string>();

// One hook, in order: a detached owner still holding the fixture has to stop before its
// tree can go. Two hooks would leave registration order as the only thing keeping that
// correct.
afterEach(async () => {
  for (const runId of detachedRunIds) {
    try {
      const target = await requestDetachedRunStop(runId);
      await target.stop();
    } catch {
      // A completed owner has already removed its endpoint.
    }
  }
  detachedRunIds.clear();
  for (const path of cleanupPaths.splice(0)) await removeTempTree(path);
});

interface Fixture {
  repo: string;
  archonHome: string;
}

const WORKFLOW_NAME = 'resume-thread';
const ORIGIN_ANCHOR_ID = '00000000-0000-4000-8000-000000003640';

/**
 * A repo, a scratch `ARCHON_HOME`, and a workflow where `settle` succeeds and `boom`
 * fails, so a resume has a completed node to skip.
 */
function makeFixture(): Fixture {
  const root = mkdtempSync(join(tmpdir(), 'archon-resume-conversation-'));
  cleanupPaths.push(root);
  const repo = join(root, 'repo');
  const archonHome = join(root, 'home');
  const workflowDir = join(repo, '.archon', 'workflows');
  mkdirSync(workflowDir, { recursive: true });
  mkdirSync(archonHome, { recursive: true });
  expect(spawnSync('git', ['init', '-q', '.'], { cwd: repo }).status).toBe(0);
  writeFileSync(
    join(workflowDir, `${WORKFLOW_NAME}.yaml`),
    [
      `name: ${WORKFLOW_NAME}`,
      'description: resume conversation threading',
      'nodes:',
      '  - id: settle',
      '    bash: echo settled',
      '  - id: boom',
      '    depends_on: [settle]',
      '    bash: exit 1',
      '',
    ].join('\n')
  );
  return { repo, archonHome };
}

function runCli(fixture: Fixture, args: string[]): { status: number | null; output: string } {
  const result = spawnSync(process.execPath, [CLI_ENTRY, ...args], {
    encoding: 'utf8',
    env: { ...process.env, ARCHON_HOME: fixture.archonHome, ARCHON_TELEMETRY_DISABLED: '1' },
  });
  return { status: result.status, output: `${result.stdout ?? ''}${result.stderr ?? ''}` };
}

/**
 * `workflow run --workflow <name> --project repo --no-follow <flags>` in the fixture repo,
 * registered first, then run by the in-process executor. `status` is the executor's exit
 * code; `output` is everything the start and its executor printed.
 */
async function startRun(
  fixture: Fixture,
  name: string,
  flags: string[] = ['--no-worktree']
): Promise<{ status: number; output: string }> {
  // The project's path is git's toplevel, which on Windows differs from realpath
  // (separators, 8.3 short names under %TEMP%).
  const cwd = (await findRepoRoot(fixture.repo)) ?? fixture.repo;
  // A suite run inside a workflow node inherits its run identity; no command here may act
  // as that node. A runner may have no USER to name the operator by.
  const env = {
    WORKFLOW_ID: '',
    ARCHON_NODE_EXECUTION: '',
    ARCHON_TRIGGER_HOST: '',
    ARCHON_HOME: fixture.archonHome,
    ARCHON_USER_ID: 'resume-conversation',
  };
  const added = await captureWorkflowCommand(fixture.archonHome, async host => {
    const registered = await registerLocalProject(host.records.codebases, {
      path: cwd,
      name: 'repo',
    });
    if (registered.status !== 'registered') throw new Error('project add refused');
  });
  if (added.status !== 0) throw new Error(added.output);
  const started = await runRoute(env, cwd, route.run, [
    ...['workflow', 'run', '--workflow', name, '--project', 'repo', '--no-follow', ...flags],
  ]);
  if (started.exitCode !== 0) throw new Error(started.stderr);
  const ran = await settle(env, cwd);
  if (ran.length !== 1) throw new Error(`expected one executor, ran ${String(ran.length)}`);
  return {
    status: ran[0].exitCode,
    output: [started, ...ran].map(output => output.stdout + output.stderr).join('\n'),
  };
}

async function resumeForeground(fixture: Fixture, id: string) {
  return captureWorkflowCommand(fixture.archonHome, async host => {
    await continueResumedRun(host, id);
  });
}

interface ThreadState {
  runId: string;
  runStatus: string;
  runConversationId: string;
  conversationIds: string[];
  /** `Dispatching workflow` messages inside the run's own thread. */
  dispatchMessages: number;
  /** The same messages in ANY thread — what tells a slow child from a misdirected one. */
  dispatchMessagesAnywhere: number;
}

/**
 * The run's thread in one read transaction: a detached child can commit between queries.
 *
 * Reads every public conversation row, not just the run's, because the defect is an EXTRA
 * row: asserting only that the run still points somewhere valid would pass while a
 * second thread collected the resumed output.
 */
function readThreadState(fixture: Fixture): ThreadState {
  return readArchonDb(fixture.archonHome, database => {
    return database.transaction(() => {
      const run = database
        .query<{ id: string; status: string; conversation_id: string }, [string]>(
          'SELECT id, status, conversation_id FROM remote_agent_workflow_runs WHERE workflow_name = ? ORDER BY started_at DESC LIMIT 1'
        )
        .get(WORKFLOW_NAME);
      if (!run) throw new Error('no run row was recorded');
      const conversationIds = database
        .query<{ id: string }, []>(
          'SELECT id FROM remote_agent_conversations WHERE hidden = 0 ORDER BY created_at'
        )
        .all()
        .map(row => row.id);
      const countDispatches = database.query<{ total: number }, [string]>(
        "SELECT COUNT(*) AS total FROM remote_agent_messages WHERE conversation_id = ? AND content LIKE 'Dispatching workflow%'"
      );
      return {
        runId: run.id,
        runStatus: run.status,
        runConversationId: run.conversation_id,
        conversationIds,
        dispatchMessages: countDispatches.get(run.conversation_id)?.total ?? 0,
        dispatchMessagesAnywhere: conversationIds.reduce(
          (total, id) => total + (countDispatches.get(id)?.total ?? 0),
          0
        ),
      };
    })();
  });
}

function removeRecordedConversation(fixture: Fixture, conversationId: string): void {
  writeArchonDb(fixture.archonHome, database => {
    database.exec('PRAGMA foreign_keys = OFF');
    database.query('DELETE FROM remote_agent_conversations WHERE id = ?').run(conversationId);
  });
}

function countMessages(fixture: Fixture): number {
  return readArchonDb(fixture.archonHome, database => {
    return (
      database
        .query<{ total: number }, []>('SELECT COUNT(*) AS total FROM remote_agent_messages')
        .get()?.total ?? 0
    );
  });
}

/** Parsed metadata of every message the run's conversation recorded with metadata. */
function readMessageMetadata(fixture: Fixture, conversationId: string): Record<string, unknown>[] {
  return readArchonDb(fixture.archonHome, database => {
    return database
      .query<{ metadata: string | null }, [string]>(
        'SELECT metadata FROM remote_agent_messages WHERE conversation_id = ? AND metadata IS NOT NULL'
      )
      .all(conversationId)
      .map(row => JSON.parse(row.metadata ?? '{}') as Record<string, unknown>)
      .filter(metadata => Object.keys(metadata).length > 0);
  });
}

function countConversations(fixture: Fixture): number {
  return readArchonDb(fixture.archonHome, database => {
    return (
      database
        .query<{ total: number }, []>('SELECT COUNT(*) AS total FROM remote_agent_conversations')
        .get()?.total ?? 0
    );
  });
}

/** Seed a failed run, optionally attaching chat provenance for same-thread checks. */
async function seedFailedRun(fixture: Fixture, chatOrigin = true): Promise<ThreadState> {
  const first = await startRun(fixture, WORKFLOW_NAME);
  // The node must genuinely execute and fail here. A non-zero status alone would also
  // accept the workflow never loading, which leaves nothing for a resume to continue.
  expect(first.output).toContain('boom');
  expect(first.status).not.toBe(0);
  if (chatOrigin) {
    const run = readThreadState(fixture);
    writeArchonDb(fixture.archonHome, database => {
      const conversationId = randomUUID();
      database
        .query(
          "INSERT INTO remote_agent_conversations (id, platform_type, platform_conversation_id, cwd) VALUES (?, 'cli', ?, ?)"
        )
        .run(conversationId, `cli-seeded-${conversationId}`, fixture.repo);
      database
        .query('UPDATE remote_agent_workflow_runs SET origin = ?, conversation_id = ? WHERE id = ?')
        .run(JSON.stringify({ conversationId }), conversationId, run.runId);
      database
        .query(
          "INSERT INTO remote_agent_messages (conversation_id, role, content) VALUES (?, 'assistant', 'Dispatching workflow: resume-thread')"
        )
        .run(conversationId);
    });
  }
  const before = readThreadState(fixture);
  expect(before.conversationIds).toEqual(chatOrigin ? [before.runConversationId] : []);
  expect(before.dispatchMessages).toBe(chatOrigin ? 1 : 0);
  return before;
}

/**
 * Block until a detached child has announced its resumed segment.
 *
 * That announcement is the last thing the thread decision can affect: the child opens
 * its conversation and then dispatches into it, so once a second `Dispatching workflow`
 * message exists anywhere, the conversation rows are already final and the assertions
 * below are reading a settled picture rather than racing the run to its end.
 *
 * The wait counts messages in ANY thread on purpose. A child that opened a second
 * conversation still announces, so this returns and lets the assertions name the split;
 * waiting on the run's own thread would turn the defect into a timeout, which reads as
 * a flaky test rather than as a wrong thread.
 */
async function waitForDetachedDispatch(fixture: Fixture): Promise<ThreadState> {
  const deadline = Date.now() + 60_000;
  let lastError: unknown;
  for (;;) {
    let state: ThreadState | undefined;
    try {
      state = readThreadState(fixture);
      if (state.dispatchMessagesAnywhere >= 2) return state;
    } catch (error) {
      // The child owns the database while it runs. `readArchonDb` waits out a held
      // lock, but this loop is already a retry, so a read that still gives up is a
      // reason to look again rather than to fail the test.
      lastError = error;
    }
    if (Date.now() > deadline) {
      throw new Error(
        state
          ? `the detached child never announced its resume: run status ${state.runStatus}, ` +
              `${String(state.dispatchMessagesAnywhere)} dispatch message(s) across ` +
              `${String(state.conversationIds.length)} conversation(s)`
          : `the fixture database stayed unreadable: ${String(lastError)}`
      );
    }
    await Bun.sleep(100);
  }
}

/**
 * Assert the resume stayed in the run's thread.
 *
 * `dispatchMessages` is the resumed segment itself: the continuation announces
 * `Dispatching workflow` to whichever conversation it opened, so a second one inside
 * the run's own thread is the positive evidence that the output landed there rather
 * than merely that no extra row appeared.
 */
function expectResumedInPlace(after: ThreadState, before: ThreadState): void {
  expect(after.runId).toBe(before.runId);
  expect(after.runConversationId).toBe(before.runConversationId);
  expect(after.conversationIds).toEqual(before.conversationIds);
  expect(after.dispatchMessages).toBe(2);
}

describe('resumed runs keep one conversation', () => {
  test('a continuation stops when its recorded conversation is missing', async () => {
    const fixture = makeFixture();
    const before = await seedFailedRun(fixture);
    removeRecordedConversation(fixture, before.runConversationId);

    const resumed = await resumeForeground(fixture, before.runId);
    expect(resumed.status).not.toBe(0);
    expect(resumed.output).toContain(
      `Conversation '${before.runConversationId}' for workflow run '${before.runId}' no longer exists.`
    );
    expect(countConversations(fixture)).toBe(1);
  }, 120_000);

  // A run created without provenance has no thread to continue. The resume stays
  // headless instead of inventing a CLI conversation and writing history into it.
  test('workflow resume --run <run-id> of an origin-free run creates no conversation', async () => {
    const fixture = makeFixture();
    await seedFailedRun(fixture, false);

    const resumed = await resumeForeground(fixture, readThreadState(fixture).runId);
    expect(resumed.output).toContain("Bash node 'boom' failed");

    const after = readThreadState(fixture);
    expect(after.runConversationId).toBe(ORIGIN_ANCHOR_ID);
    expect(after.conversationIds).toEqual([]);
    expect(countMessages(fixture)).toBe(0);
  }, 120_000);

  test('workflow resume --run <run-id> continues the run existing thread', async () => {
    const fixture = makeFixture();
    const before = await seedFailedRun(fixture);

    const resumed = await resumeForeground(fixture, before.runId);
    // The resume re-executes the failed node, so it fails again — the run stays in the
    // same state it started in and the only thing under test is where the output went.
    expect(resumed.output).toContain("Bash node 'boom' failed");

    expectResumedInPlace(readThreadState(fixture), before);
    // The executor marks its startup message with the transient `segment` layout hint.
    // History keeps the durable fields and drops that hint.
    const metadata = readMessageMetadata(fixture, before.runConversationId);
    expect(metadata).toContainEqual(expect.objectContaining({ category: 'workflow_status' }));
    expect(metadata.filter(entry => 'segment' in entry)).toEqual([]);
  }, 120_000);

  test('workflow resume --run <run-id> keeps its detached owner in the run existing thread', async () => {
    const fixture = makeFixture();
    const before = await seedFailedRun(fixture);

    const launched = runCli(fixture, [
      'workflow',
      'resume',
      '--run',
      before.runId,
      '--cwd',
      fixture.repo,
      '--json',
    ]);
    if (launched.status !== 0) throw new Error(`detached resume failed: ${launched.output}`);
    const ack = JSON.parse(launched.output.trim()) as {
      ok: boolean;
      runs: { runId: string; workflowName: string }[];
    };
    detachedRunIds.add(before.runId);
    expect(ack).toMatchObject({
      ok: true,
      runs: [{ runId: before.runId, workflowName: WORKFLOW_NAME }],
    });

    expectResumedInPlace(await waitForDetachedDispatch(fixture), before);
  }, 120_000);
});

interface RunRow {
  id: string;
  status: string;
  conversation_id: string;
}

/** Add a workflow to the fixture repo and run it once. */
async function seedRun(fixture: Fixture, name: string, nodes: string[]): Promise<RunRow> {
  writeFileSync(
    join(fixture.repo, '.archon', 'workflows', `${name}.yaml`),
    [`name: ${name}`, 'description: origin-free continuation', 'nodes:', ...nodes, ''].join('\n')
  );
  await startRun(fixture, name);
  return readRun(fixture, name);
}

function readRun(fixture: Fixture, name: string): RunRow {
  return readArchonDb(fixture.archonHome, database => {
    const run = database
      .query<RunRow, [string]>(
        'SELECT id, status, conversation_id FROM remote_agent_workflow_runs WHERE workflow_name = ? ORDER BY started_at DESC LIMIT 1'
      )
      .get(name);
    if (!run) throw new Error(`no run row was recorded for ${name}`);
    return run;
  });
}

function readRunRow(fixture: Fixture, runId: string): unknown {
  return readArchonDb(fixture.archonHome, database =>
    database.query('SELECT * FROM remote_agent_workflow_runs WHERE id = ?').get(runId)
  );
}

function listConversationIds(fixture: Fixture): string[] {
  return readArchonDb(fixture.archonHome, database => {
    return database
      .query<{ id: string }, []>('SELECT id FROM remote_agent_conversations')
      .all()
      .map(row => row.id);
  });
}

/** The origin-free outcome: only the hidden anchor exists, and no history was written. */
function expectNoConversation(fixture: Fixture): void {
  expect(listConversationIds(fixture)).toEqual([ORIGIN_ANCHOR_ID]);
  expect(countMessages(fixture)).toBe(0);
}

// Every CLI continuation entry point resolves the same destination, so each must stay
// headless for a run created without provenance.
/**
 * Leave the seeded run the way a killed process leaves it: still `running`, owned by a
 * process on this host that no longer answers. Returns the execution claim it holds.
 */
function markKilledWhileRunning(fixture: Fixture, runId: string): string {
  const claim = randomUUID();
  const owner = { host: hostname(), pid: 999_999, uid: process.getuid?.() };
  writeArchonDb(fixture.archonHome, database =>
    database
      .query(
        "UPDATE remote_agent_workflow_runs SET status = 'running', completed_at = NULL, metadata = json_set(metadata, '$.execution_claim', ?, '$.execution_owner', json(?)) WHERE id = ?"
      )
      .run(claim, JSON.stringify(owner), runId)
  );
  return claim;
}

function readRunClaim(fixture: Fixture, runId: string): { status: string; claim: string | null } {
  return readArchonDb(fixture.archonHome, database => {
    const row = database
      .query<{ status: string; claim: string | null }, [string]>(
        "SELECT status, json_extract(metadata, '$.execution_claim') AS claim FROM remote_agent_workflow_runs WHERE id = ?"
      )
      .get(runId);
    if (!row) throw new Error(`run ${runId} missing`);
    return row;
  });
}

describe('a run its killed process left running', () => {
  test('workflow resume --run <run-id> continues it from its completed nodes', async () => {
    const fixture = makeFixture();
    const before = await seedFailedRun(fixture, false);
    const claim = markKilledWhileRunning(fixture, before.runId);

    const resumed = await resumeForeground(fixture, before.runId);

    // `boom` runs again and fails; `settle` completed before the kill and is skipped.
    expect(resumed.output).toContain("Bash node 'boom' failed");
    expect(resumed.output).not.toContain('settled');
    const after = readRunClaim(fixture, before.runId);
    expect(after.status).toBe('failed');
    expect(after.claim).not.toBe(claim);
  }, 120_000);

  test('workflow resume --run <run-id> refuses while its owner answers and names the owner', async () => {
    const fixture = makeFixture();
    const before = await seedFailedRun(fixture, false);
    const claim = markKilledWhileRunning(fixture, before.runId);
    const owner = await startRunLiveOwner(before.runId);
    try {
      const resumed = await resumeForeground(fixture, before.runId);

      expect(resumed.status).toBe(1);
      expect(resumed.output).toContain(`host ${hostname()}, pid 999999`);
      expect(readRunClaim(fixture, before.runId)).toEqual({ status: 'running', claim });
    } finally {
      await owner.close();
    }
  }, 120_000);
});

describe('origin-free continuations stay headless', () => {
  // The owner resumes its own durable wait under the destination it already resolved.
  test('a durable wait resumed by its owner keeps an origin-free run headless', async () => {
    const fixture = makeFixture();
    const marker = join(fixture.repo, 'gate-open');
    // A resume needs a completed node to skip, so `warmup` precedes the failing gate.
    const seeded = await seedRun(fixture, 'wait-origin-free', [
      '  - id: warmup',
      '    bash: echo warm',
      '  - id: gate',
      '    depends_on: [warmup]',
      `    bash: test -f ${JSON.stringify(marker)}`,
      '  - id: cooldown',
      '    depends_on: [gate]',
      '    wait:',
      '      event: ready',
      '      deadline_ms: 500',
      '  - id: after',
      '    depends_on: [cooldown]',
      '    bash: echo after',
    ]);
    expect(seeded.status).toBe('failed');
    writeFileSync(marker, '');

    const resumed = await resumeForeground(fixture, seeded.id);
    expect(resumed.output).toContain('this process resumes the run when it comes due');
    // An event wait's pause output names the ref the operator signals it with.
    expect(resumed.output).toContain(`archon workflow signal --ref ${seeded.id}:`);
    expect(resumed.status).toBe(0);
    expect(readRun(fixture, 'wait-origin-free').status).toBe('completed');
    expectNoConversation(fixture);
  }, 120_000);
});

test('an accepted or refused resume leaves the record of the run worktree as it was', async () => {
  const fixture = makeFixture();
  const git = (...args: string[]) => {
    const result = spawnSync('git', ['-C', fixture.repo, ...args], { encoding: 'utf8' });
    if (result.status !== 0) throw new Error(result.stderr);
  };
  git('config', 'user.name', 'Test');
  git('config', 'user.email', 'test@example.com');
  git('config', 'commit.gpgsign', 'false');
  git('add', '.archon');
  git('commit', '-qm', 'seed workflow');
  git('branch', '-M', 'dev');
  const remote = join(fixture.archonHome, 'remote.git');
  git('init', '--bare', '-q', remote);
  git('remote', 'add', 'origin', remote);
  git('push', '-q', 'origin', 'dev');
  writeFileSync(join(fixture.repo, '.archon', 'config.yaml'), 'worktree:\n  baseBranch: dev\n');
  const first = await startRun(fixture, WORKFLOW_NAME, ['--branch', 'resume-adoption']);
  expect(first.output).toContain('boom');
  const before = readThreadState(fixture);
  expect(before.runStatus).toBe('failed');
  const readRecords = () =>
    readArchonDb(fixture.archonHome, database =>
      database
        .query<{ id: string; working_path: string; metadata: string }, []>(
          'SELECT * FROM remote_agent_isolation_environments'
        )
        .all()
    );
  const created = readRecords();
  expect(created).toHaveLength(1);
  const [{ id, working_path: worktree, metadata }] = created;
  expect(JSON.parse(metadata).adopted).toBe(false);
  expect(worktree).not.toBe(fixture.repo);

  const resumed = await resumeForeground(fixture, before.runId);
  expect(resumed.output).toContain('boom');
  expect(readRecords()).toEqual(created);
  const failedAgain = readRunRow(fixture, before.runId);

  // Refused by the ownership check, before the engine is asked.
  const link = join(worktree, '.git');
  const linkContent = readFileSync(link, 'utf8');
  rmSync(link);
  const broken = await resumeForeground(fixture, before.runId);
  expect(broken.status).toBe(1);
  expect(broken.output).toContain('Cannot verify worktree ownership');
  expect(readRecords()).toEqual(created);
  expect(readRunRow(fixture, before.runId)).toEqual(failedAgain);
  writeFileSync(link, linkContent);

  // Refused by the store, after the check passed: another host is removing the checkout.
  writeArchonDb(fixture.archonHome, database => {
    database.query('UPDATE remote_agent_isolation_environments SET metadata = ? WHERE id = ?').run(
      JSON.stringify({
        ...JSON.parse(metadata),
        [WORKTREE_REMOVAL_OWNER]: { host: 'other-host', pid: 1, instance: 'x' },
      }),
      id
    );
  });
  const claimed = readRecords();
  const released = await resumeForeground(fixture, before.runId);
  expect(released.status).toBe(1);
  expect(released.output).toContain('the worktree it runs in is being removed');
  expect(readRecords()).toEqual(claimed);
  expect(readRunRow(fixture, before.runId)).toEqual(failedAgain);
});
