// @archon-test-isolated
/**
 * A thread's runs share its worktree, and its first start creates it detached: a second start
 * typed while that worktree is still being set up waits for the setup, says so, and can be
 * cancelled while it waits. Real git, SQLite and engine. Chat has no command that operates a
 * run, so the tests end and cancel runs through the operations every surface calls.
 */
import { expect, test } from 'bun:test';
import { existsSync } from 'node:fs';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createCodebase } from '../../db/codebases';
import { getOrCreateConversation } from '../../db/conversations';
import { handleMessage } from '../orchestrator-agent';
import { getDatabase } from '../../db/connection';
import { createWorkflowDeps } from '../../workflows/store-adapter';
import { createSqlWorkflowOperations } from '../../workflows/sql-host';
import {
  GATED,
  NEXT,
  type Thread,
  openThread,
  paused,
  postedInThread,
  runOf,
  status,
  THREAD,
  threadRunPaths,
  useThreadRunFixture,
  waitFor,
} from '../../test/thread-run-harness';

useThreadRunFixture();

/**
 * Make the project a git repository whose `gated-wt` and `next-wt` use the thread's worktree,
 * created with a setup step that runs until the test releases it.
 */
async function coldThreadCheckout(): Promise<{
  setupStarted: string;
  setupReleased: string;
  releaseSetup: () => Promise<void>;
}> {
  const { root, project } = threadRunPaths();
  for (const args of [
    ['init', '-q', '--initial-branch=main'],
    ['add', '-A'],
    ['commit', '-q', '-m', 'base'],
  ]) {
    const git = Bun.spawnSync(['git', '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], {
      cwd: project,
    });
    expect(git.exitCode, git.stderr.toString()).toBe(0);
  }
  const setupStarted = join(root, 'setup-started');
  const setupReleased = join(root, 'setup-released');
  // postCreate runs through bash, which strips the backslashes from a Windows path;
  // Git for Windows' bash accepts D:/... instead.
  const shPath = (path: string): string => path.replaceAll('\\', '/');
  await writeFile(
    join(project, '.archon', 'config.yaml'),
    `worktree:\n  postCreate:\n    - touch '${shPath(setupStarted)}' && while [ ! -f '${shPath(setupReleased)}' ]; do sleep 0.05; done\n`
  );
  for (const [name, body] of [
    ['gated-wt', GATED.replace('name: gated', 'name: gated-wt')],
    ['next-wt', NEXT.replace('name: next', 'name: next-wt')],
  ])
    await writeFile(
      join(project, '.archon', 'workflows', `${name}.yaml`),
      body.replace('worktree:\n  enabled: false\n', '')
    );
  return { setupStarted, setupReleased, releaseSetup: () => writeFile(setupReleased, '') };
}

/** Start `gated-wt`, then `next-wt` while the first start is still setting up the worktree. */
async function startDuringSetup(thread: Thread): Promise<{ holder: string; queued: string }> {
  const { setupStarted, releaseSetup } = await coldThreadCheckout();
  await thread.type('/workflow run gated-wt');
  const holder = (await runOf('gated-wt')).id;
  await waitFor(() => existsSync(setupStarted), 'the worktree setup to start');
  await thread.type('/workflow run next-wt');
  const queued = (await runOf('next-wt')).id;
  // The second start says what it waits for, and waits for it without preparing anything.
  expect((await postedInThread(thread, 'being prepared by run')).text).toContain(holder);
  expect(await status(queued)).toBe('pending');
  const row = await createWorkflowDeps().store.getWorkflowRun(queued);
  expect(row?.metadata.start_wait).toMatchObject({ kind: 'checkout', heldBy: holder });
  pendingRelease = releaseSetup;
  return { holder, queued };
}
let pendingRelease: (() => Promise<void>) | undefined;

test("a start that arrives while the thread's new worktree is still being set up waits for that setup, then for its holder", async () => {
  const thread = await openThread();
  const { holder, queued } = await startDuringSetup(thread);
  await pendingRelease?.();

  await paused(holder, 'review');
  await postedInThread(thread, `Waiting for this checkout, held by run ${holder}`);
  expect(await status(queued)).toBe('pending');
  await createSqlWorkflowOperations().abandonWorkflow(holder, {
    kind: 'user',
    userId: thread.userId,
  });
  await waitFor(async () => (await status(queued)) === 'completed', 'the waiting start');
  await thread.settled();
}, 60_000);

test("a start waiting for the thread's worktree setup is cancelled, and never runs", async () => {
  const thread = await openThread();
  const { holder, queued } = await startDuringSetup(thread);
  await createSqlWorkflowOperations().cancelWorkflow(queued, {
    kind: 'user',
    userId: thread.userId,
  });
  expect(await status(queued)).toBe('cancelled');

  await pendingRelease?.();
  await paused(holder, 'review');
  await thread.settled();
  expect(await status(queued)).toBe('cancelled');
  const { rows } = await getDatabase().query<{ event_type: string }>(
    'SELECT event_type FROM remote_agent_workflow_events WHERE workflow_run_id = $1',
    [queued]
  );
  expect(rows.map(row => row.event_type)).not.toContain('workflow_started');
  expect(
    thread.sent
      .filter(message => message.metadata?.workflowResult?.runId === queued)
      .map(card => card.text.split('\n')[0])
  ).toEqual([expect.stringContaining('was cancelled')]);
}, 60_000);

test("a project switch typed while the thread's worktree is set up keeps the switch's binding", async () => {
  const { setupStarted, releaseSetup } = await coldThreadCheckout();
  const other = join(threadRunPaths().root, 'other');
  await mkdir(other, { recursive: true });
  const { id: otherId } = await createCodebase({ name: 'other', default_cwd: other });
  const thread = await openThread();
  await thread.type('/workflow run gated-wt');
  const holder = (await runOf('gated-wt')).id;
  await waitFor(() => existsSync(setupStarted), 'the worktree setup to start');
  await thread.type('/setproject other');
  await releaseSetup();

  // The run keeps the checkout it was started for; the thread now names the other project,
  // with no checkout, as the switch left it.
  await paused(holder, 'review');
  await thread.settled();
  const { rows } = await getDatabase().query<{
    codebase_id: string | null;
    isolation_env_id: string | null;
  }>(
    'SELECT codebase_id, isolation_env_id FROM remote_agent_conversations WHERE platform_conversation_id = $1',
    [THREAD]
  );
  expect(rows[0]).toEqual({ codebase_id: otherId, isolation_env_id: null });
}, 60_000);

test("a switch away and back typed while the thread's worktree is set up keeps the last switch's binding", async () => {
  const { setupStarted, releaseSetup } = await coldThreadCheckout();
  const other = join(threadRunPaths().root, 'other');
  await mkdir(other, { recursive: true });
  await createCodebase({ name: 'other', default_cwd: other });
  const thread = await openThread();
  await thread.type('/workflow run gated-wt');
  const holder = (await runOf('gated-wt')).id;
  await waitFor(() => existsSync(setupStarted), 'the worktree setup to start');
  await thread.type('/setproject other');
  await thread.type('/setproject project');
  await releaseSetup();

  // The thread names the start's project again, but by a later selection, which left it with
  // no checkout; the run keeps the checkout it was started for.
  await paused(holder, 'review');
  await thread.settled();
  const { rows } = await getDatabase().query<{
    cwd: string | null;
    isolation_env_id: string | null;
  }>(
    'SELECT cwd, isolation_env_id FROM remote_agent_conversations WHERE platform_conversation_id = $1',
    [THREAD]
  );
  expect(rows[0]).toEqual({ cwd: null, isolation_env_id: null });
}, 60_000);

/**
 * A completed `next-wt` run started in another thread of the project, whose worktree survives:
 * a run to adopt. Its own setup is not held. The workflows are committed first, since an
 * adoption reads its workflow from the adopted worktree.
 */
async function completedRunInWorktree(
  codebaseId: string,
  setupReleased: string
): Promise<{ id: string; workingPath: string }> {
  const commit = Bun.spawnSync(
    ['sh', '-c', 'git add -A && git -c user.name=t -c user.email=t@t commit -q -m workflows'],
    { cwd: threadRunPaths().project }
  );
  expect(commit.exitCode, commit.stderr.toString()).toBe(0);
  await writeFile(setupReleased, '');
  const elsewhere = 'C2:1700000000.000200';
  await getOrCreateConversation('slack', elsewhere, codebaseId);
  const detached: Promise<void>[] = [];
  await handleMessage(
    {
      capabilities: { messagePersistence: 'core' },
      sendMessage: async () => {},
      ensureThread: async id => id,
      getStreamingMode: () => 'batch',
      getPlatformType: () => 'slack',
      start: async () => {},
      stop: () => {},
    },
    elsewhere,
    '/workflow run next-wt',
    {
      actor: { kind: 'operator' },
      isolationHints: { workflowType: 'thread', workflowId: elsewhere },
      onRunDetached: ({ settled }) => detached.push(settled),
    }
  );
  await Promise.all(detached);
  const { rows } = await getDatabase().query<{
    id: string;
    status: string;
    working_path: string | null;
  }>(
    "SELECT id, status, working_path FROM remote_agent_workflow_runs WHERE workflow_name = 'next-wt'"
  );
  const run = rows[0];
  expect(run?.status).toBe('completed');
  if (!run?.working_path) throw new Error('the adopted run recorded no working path');
  expect(existsSync(run.working_path)).toBe(true);
  await rm(setupReleased);
  return { id: run.id, workingPath: run.working_path };
}

test("an adoption queued behind the thread's worktree setup keeps a project switch's binding, and runs in the adopted worktree", async () => {
  const { setupStarted, setupReleased, releaseSetup } = await coldThreadCheckout();
  const other = join(threadRunPaths().root, 'other');
  await mkdir(other, { recursive: true });
  const { id: otherId } = await createCodebase({ name: 'other', default_cwd: other });
  const thread = await openThread();
  const { rows: threadRows } = await getDatabase().query<{ codebase_id: string }>(
    'SELECT codebase_id FROM remote_agent_conversations WHERE platform_conversation_id = $1',
    [THREAD]
  );
  const adopted = await completedRunInWorktree(threadRows[0]?.codebase_id ?? '', setupReleased);

  await thread.type('/workflow run gated-wt');
  const holder = (await runOf('gated-wt')).id;
  await waitFor(() => existsSync(setupStarted), 'the worktree setup to start');
  await thread.type('/workflow run next-wt', { adoptRunId: adopted.id });
  expect((await postedInThread(thread, 'being prepared by run')).text).toContain(holder);
  await thread.type('/setproject other');
  await releaseSetup();

  await paused(holder, 'review');
  await postedInThread(thread, 'Adopting prior run');
  await thread.settled();
  const { rows: adopters } = await getDatabase().query<{
    status: string;
    working_path: string | null;
  }>('SELECT status, working_path FROM remote_agent_workflow_runs WHERE adopted_from_run_id = $1', [
    adopted.id,
  ]);
  // The adopting run keeps the checkout it adopted; the thread keeps the switch's binding.
  expect(adopters).toEqual([{ status: 'completed', working_path: adopted.workingPath }]);
  const { rows } = await getDatabase().query<{
    codebase_id: string | null;
    cwd: string | null;
    isolation_env_id: string | null;
  }>(
    'SELECT codebase_id, cwd, isolation_env_id FROM remote_agent_conversations WHERE platform_conversation_id = $1',
    [THREAD]
  );
  expect(rows[0]).toEqual({ codebase_id: otherId, cwd: null, isolation_env_id: null });
}, 60_000);
