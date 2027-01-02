/**
 * A run a chat message asks for, end to end on this server: the assistant's `runStart` tool
 * starts it through the operator table, the server's resource-start host drains it (admits,
 * queues or refuses it, picks the checkout, binds it back to the conversation) and delivers
 * the run to the conversation's platform. Real SQLite, engine, drain and git. The tests abandon
 * runs through the operations every surface calls.
 */
import { expect, spyOn, test } from 'bun:test';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { OpenAPIHono } from '@hono/zod-openapi';
import { getRunArtifactsDirForRoot } from '@archon/paths/archon-paths';
import * as engineFingerprint from '@archon/paths/engine-fingerprint';
import { getTriggersPath } from '@archon/core/workflows/trigger-files';
import { registerOperatorOperationRoutes } from '../routes/api.operator-operations';
import { join } from 'node:path';
import { createCodebase } from '@archon/core/db/codebases';
import { getDatabase } from '@archon/core/db/connection';
import {
  createSqlWorkflowHost,
  createSqlWorkflowOperations,
} from '@archon/core/workflows/sql-host';
import { invokeOperation } from '@archon/core/operations/operation';
import { operatorOperations } from '@archon/core/operations/operator-operations';
import {
  CLEAN_WT,
  chatStartPaths,
  conversationRow,
  openChat,
  paused,
  posted,
  resultCard,
  runOf,
  runsOf,
  scriptStart,
  sentTo,
  THREAD,
  useChatStartFixture,
  waitFor,
  WEB,
  writeProjectConfig,
} from '../test/chat-start-harness';

useChatStartFixture();

const operations = createSqlWorkflowOperations();

test('a start asked for in a thread is announced with its link, run as the thread user, its question in the thread', async () => {
  const chat = await openChat();
  await chat.start('gated');
  const run = await runOf('gated');
  const announcement = (await posted(chat, THREAD, `run \`${run.id}\``)).text;
  expect(announcement).toContain(`https://archon.example.test/console/r/${run.id}`);
  expect(run.user_id).toBe(chat.userId);
  expect(run.conversation_id).toBe((await conversationRow(THREAD)).id);

  await paused(run.id, 'review');
  const question = (await posted(chat, THREAD, 'Approve the plan?')).text;
  expect(question).toContain(`archon workflow answer --ref ${run.id}:`);
  await chat.settled();
  await operations.abandonWorkflow(run.id, { kind: 'user', userId: chat.userId });
}, 60_000);

test('a run started from a message with a file has the file after the upload is gone', async () => {
  const chat = await openChat();
  const upload = join(chatStartPaths().project, '..', 'upload_spec.pdf');
  await writeFile(upload, 'the spec');
  scriptStart('gated');
  await chat.type('run gated on this', 'web', [
    { path: upload, name: 'spec.pdf', mimeType: 'application/pdf', size: 8 },
  ]);
  await rm(upload);
  const run = await runOf('gated');
  await paused(run.id, 'review');
  const recorded = await createSqlWorkflowHost().deps.store.getWorkflowRun(run.id);
  const folder = join(
    getRunArtifactsDirForRoot(recorded?.output_root ?? '', run.id),
    'message-files'
  );
  expect(recorded?.user_message).toContain(folder);
  expect(await readFile(join(folder, '1-spec.pdf'), 'utf8')).toBe('the spec');
  await operations.abandonWorkflow(run.id, { kind: 'user', userId: chat.userId });
  await chat.settled();
}, 60_000);

test('a start on a checkout a paused run holds is queued behind it, and runs once the holder ends and the host drains', async () => {
  const chat = await openChat();
  await chat.start('gated');
  const holder = (await runOf('gated')).id;
  await paused(holder, 'review');

  await chat.start('next');
  // A queued start has no run row yet; it names the run it admits as.
  const start = chat.started.at(-1);
  expect(start?.status).toBe('queued');
  const queued = String(start?.runId);
  expect(await runsOf('next')).toEqual([]);
  // The thread is told at once what the start waits behind.
  expect(sentTo(chat, THREAD, queued)?.text).toContain(holder);

  await operations.abandonWorkflow(holder, { kind: 'user', userId: chat.userId });
  // As the server's continuation tick does.
  await chat.serverStarts.drain();
  await waitFor(() => resultCard(chat.sent, queued) !== undefined, 'the queued run to settle');
  await chat.settled();
  expect(await runOf('next')).toMatchObject({ id: queued, status: 'completed' });
  const card = resultCard(chat.sent, queued);
  expect(card?.to).toBe(THREAD);
  expect(card?.text).toContain('next-result-7f3a');
}, 60_000);

test('a start missing a required input is refused to the assistant, and leaves no run and no checkout', async () => {
  const chat = await openChat();
  // The table's refusal, as it words it, naming the input; nothing was started.
  expect(await chat.start('needs-input')).toMatchObject({
    ok: false,
    refusal: { code: 'missing_inputs', message: expect.stringContaining("'label'") },
  });
  expect(chat.started).toEqual([]);
  expect(await runsOf('needs-input')).toEqual([]);
  const { rows } = await getDatabase().query<{ n: number }>(
    'SELECT COUNT(*) AS n FROM remote_agent_isolation_environments'
  );
  expect(Number(rows[0]?.n)).toBe(0);
}, 60_000);

async function isolationEnvs(): Promise<
  readonly { id: string; working_path: string; status: string }[]
> {
  const { rows } = await getDatabase().query<{ id: string; working_path: string; status: string }>(
    'SELECT id, working_path, status FROM remote_agent_isolation_environments'
  );
  return rows;
}

test("an unbound thread's first start cuts a worktree and binds it back; it outlives a clean run, and the thread's next start runs in it", async () => {
  const chat = await openChat();
  await chat.start('clean-wt');
  await chat.settled();
  const [first] = await runsOf('clean-wt');
  const [env] = await isolationEnvs();
  // Nothing in it is unsaved, but the thread keeps it: release leaves a conversation's checkout.
  expect(env).toMatchObject({ status: 'active', working_path: first?.working_path });
  expect(first?.working_path).not.toBe(chatStartPaths().project);
  const thread = await conversationRow(THREAD);
  expect(thread.isolation_env_id).toBe(env?.id ?? 'none');
  // A plain message in the thread works in its cwd, which must still be there.
  expect(thread.cwd).toBe(env?.working_path ?? 'none');
  expect(existsSync(env?.working_path ?? 'none')).toBe(true);

  await chat.start('clean-wt');
  await chat.settled();
  const runs = await runsOf('clean-wt');
  expect(runs.map(run => [run.status, run.working_path])).toEqual([
    ['completed', env?.working_path ?? 'none'],
    ['completed', env?.working_path ?? 'none'],
  ]);
  expect((await isolationEnvs()).map(row => [row.id, row.status])).toEqual([
    [env?.id ?? 'none', 'active'],
  ]);
}, 60_000);

test('a web start runs in a worker conversation with its own worktree, announced in the parent, which stays unbound', async () => {
  const chat = await openChat();
  await chat.start('mark-wt', 'web');
  await chat.settled();
  const run = await runOf('mark-wt');
  const parent = await conversationRow(WEB);
  expect(run.parent_conversation_id).toBe(parent.id);
  expect(run.conversation_id).not.toBe(parent.id);
  const { rows } = await getDatabase().query<{
    platform_conversation_id: string;
    isolation_env_id: string | null;
  }>(
    'SELECT platform_conversation_id, isolation_env_id FROM remote_agent_conversations WHERE id = $1',
    [run.conversation_id]
  );
  const worker = rows[0];
  const [env] = await isolationEnvs();
  expect(env?.working_path).toBe(run.working_path ?? 'none');
  expect(run.working_path).not.toBe(chatStartPaths().project);
  // A worker's worktree is its run's, not a conversation's: completion releases it.
  expect(worker?.isolation_env_id).toBeNull();

  const announcement = await posted(chat, WEB, `run \`${run.id}\``);
  expect(announcement.metadata?.workflowDispatch?.workerConversationId).toBe(
    worker?.platform_conversation_id ?? 'none'
  );
  expect(parent.isolation_env_id).toBeNull();
}, 60_000);

test('a web start that leaves its worktree clean has it released at completion', async () => {
  const chat = await openChat();
  await chat.start('clean-wt', 'web');
  await chat.settled();
  expect((await runOf('clean-wt')).status).toBe('completed');
  expect((await isolationEnvs()).map(row => row.status)).toEqual(['destroyed']);
}, 60_000);

test('a start that names no conversation binds none, so completion releases its clean worktree', async () => {
  const chat = await openChat();
  const outcome = await invokeOperation(
    operatorOperations.runStart,
    chat.operatorDeps,
    { workflow: 'clean-wt', project: chat.codebaseId },
    { kind: 'user', userId: chat.userId },
    'cli'
  );
  expect(outcome.ok).toBe(true);
  await waitFor(
    async () => (await isolationEnvs()).some(row => row.status === 'destroyed'),
    'the clean worktree to be released'
  );
  expect((await runOf('clean-wt')).status).toBe('completed');
}, 60_000);

test("a workflow committed only on the checkout's branch is refused, and the refusal says where starts read definitions", async () => {
  const { project } = chatStartPaths();
  await writeFile(
    join(project, '.archon', 'workflows', 'feat.yaml'),
    CLEAN_WT.replace('clean-wt', 'feat')
  );
  for (const args of [
    ['checkout', '-q', '-b', 'feature'],
    ['add', '-A'],
    ['commit', '-q', '-m', 'feat workflow'],
  ]) {
    const git = Bun.spawnSync(['git', '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], {
      cwd: project,
    });
    expect(git.exitCode, git.stderr.toString()).toBe(0);
  }
  const chat = await openChat();
  const answer = await chat.start('feat');

  expect(answer.ok).toBe(false);
  const refusal = JSON.stringify(answer.refusal);
  expect(refusal).toContain("workflow 'feat'");
  expect(refusal).toContain("base branch as fetched, with the checkout's uncommitted files on top");
  expect(refusal).toContain('a workflow committed only on another branch is not seen');
  expect(chat.started).toEqual([]);
  expect(await runsOf('feat')).toEqual([]);
}, 60_000);

test("a project switch typed while the thread's worktree is set up keeps the switch's binding", async () => {
  const { root } = chatStartPaths();
  const setupStarted = join(root, 'setup-started');
  const setupReleased = join(root, 'setup-released');
  // postCreate runs through bash, which strips the backslashes from a Windows path.
  const sh = (path: string): string => path.replaceAll('\\', '/');
  await writeProjectConfig(
    `worktree:\n  postCreate:\n    - touch '${sh(setupStarted)}' && while [ ! -f '${sh(setupReleased)}' ]; do sleep 0.05; done\n`
  );
  const other = join(root, 'other');
  await mkdir(other, { recursive: true });
  const { id: otherId } = await createCodebase({ name: 'other', default_cwd: other });
  const chat = await openChat();
  await chat.start('mark-wt');
  await waitFor(() => existsSync(setupStarted), 'the worktree setup to start');
  await chat.type('/setproject other');
  await writeFile(setupReleased, '');
  await chat.settled();

  // The run kept the checkout it was started for; the thread names the other project, with
  // no checkout, as the switch left it.
  expect((await runOf('mark-wt')).status).toBe('completed');
  expect(await conversationRow(THREAD)).toMatchObject({
    codebase_id: otherId,
    isolation_env_id: null,
  });
}, 60_000);

test('a start a fault stopped is answered as not begun over HTTP and in chat, and this server starts it on its next pass', async () => {
  const chat = await openChat();
  const app = new OpenAPIHono();
  registerOperatorOperationRoutes(app, {
    ...chat.operatorDeps,
    runStart: { ...chat.operatorDeps.runStart, runAs: async () => chat.userId },
  });
  // A file where the triggers directory belongs, so it cannot be listed.
  await writeFile(getTriggersPath(), '');
  const response = await app.request('/api/run/start', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ workflow: 'gated', project: chat.codebaseId }),
  });
  expect(response.status).toBe(409);
  const { refusal } = (await response.json()) as { refusal: { receiptId: string } };
  expect(refusal).toMatchObject({
    code: 'start_not_prepared',
    reason: expect.stringContaining('ENOTDIR'),
    retry: { by: 'this_server', command: 'archon trigger drain --host chat-start-host' },
  });

  await chat.start('next');
  expect((await posted(chat, THREAD, 'it did not begin')).text).toContain('ENOTDIR');

  await rm(getTriggersPath());
  await chat.serverStarts.drain();
  const run = await runOf('gated');
  await paused(run.id, 'review');
  await operations.abandonWorkflow(run.id, { kind: 'user', userId: chat.userId });
  await chat.serverStarts.drain();
  await chat.settled();
}, 60_000);

test('a server whose engine was replaced answers that the installed version starts what it cannot load, and why', async () => {
  const chat = await openChat();
  const app = new OpenAPIHono();
  registerOperatorOperationRoutes(app, {
    ...chat.operatorDeps,
    runStart: { ...chat.operatorDeps.runStart, runAs: async () => chat.userId },
  });
  await writeFile(
    join(chatStartPaths().project, '.archon', 'workflows', 'newer.yaml'),
    'name: newer\ndescription: New.\nnodes:\n  - id: a\n    bash: echo a\n  - id: b\n    bash: echo b\n    depends_on: [a]\n    trigger_rule: some_future_rule\n'
  );
  const changed = spyOn(engineFingerprint, 'engineChangedSinceLoad').mockReturnValue(true);
  try {
    const response = await app.request('/api/run/start', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ workflow: 'newer', project: chat.codebaseId }),
    });
    expect(response.status).toBe(409);
    const { refusal } = (await response.json()) as { refusal: { message: string } };
    expect(refusal).toMatchObject({
      code: 'start_not_prepared',
      reason: expect.stringMatching(/Restart `archon serve`.* What failed: .*trigger_rule/s),
      retry: { by: 'installed_version', command: 'archon trigger drain --host chat-start-host' },
    });
    expect(refusal.message).toContain('does not try it again');
  } finally {
    changed.mockRestore();
  }
  await chat.settled();
}, 60_000);
