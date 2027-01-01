/**
 * A run the chat assistant starts or resumes through its tools, end to end on this server: the
 * real chat turn, operator table, drain, engine and SQLite of the chat-start harness.
 */
import { expect, test } from 'bun:test';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createCodebase } from '@archon/core/db/codebases';
import { getDatabase } from '@archon/core/db/connection';
import { createSqlWorkflowOperations } from '@archon/core/workflows/sql-host';
import {
  chatStartPaths,
  conversationRow,
  initGitProject,
  NEXT,
  openChat,
  paused,
  posted,
  resultCard,
  runOf,
  runsOf,
  scriptAssistant,
  sentTo,
  THREAD,
  useChatStartFixture,
  waitFor,
  WEB,
} from '../test/chat-start-harness';

useChatStartFixture();

test('beside a paused run the assistant starts a new one, and resumes the paused one only by its id', async () => {
  const chat = await openChat();
  await chat.start('gated');
  const { id: old } = await runOf('gated');
  await paused(old, 'review');

  const started = await chat.start('gated');
  // The thread keeps one checkout, which the paused run holds.
  expect(started).toMatchObject({ ok: true, status: 'queued' });
  expect(chat.started.map(start => start.runId)).toEqual([old, String(started.runId)]);
  expect(sentTo(chat, THREAD, String(started.runId))?.text).toContain(old);
  expect(await runsOf('gated')).toMatchObject([{ id: old, status: 'paused' }]);

  const question = (await posted(chat, THREAD, 'Approve the plan?')).text;
  const ref = /--ref (\S+)/.exec(question)?.[1];
  const replies: Record<string, unknown>[] = [];
  scriptAssistant(async call => {
    replies.push(await call('attentionAnswer', { ref, choose: ['approve'] }));
    replies.push(await call('runResume', { run: old }));
  });
  await chat.type('approve the first one and go on with it');
  expect(replies).toMatchObject([{ ok: true }, { ok: true }]);
  await paused(old, 'ask');
  expect(chat.started).toHaveLength(2);

  await chat.settled();
  await createSqlWorkflowOperations().abandonWorkflow(old, { kind: 'user', userId: chat.userId });
}, 60_000);

test('a failed run is resumed under its own id when the assistant is asked to go on with it', async () => {
  await writeFile(
    join(chatStartPaths().project, '.archon', 'workflows', 'fails-once.yaml'),
    'name: fails-once\ndescription: fails the first time\nworktree:\n  enabled: false\nnodes:\n' +
      '  - id: flaky\n    bash: test -e tried || { touch tried; exit 1; }\n'
  );
  const chat = await openChat();
  await chat.start('fails-once');
  await chat.settled();
  const { id, status } = await runOf('fails-once');
  expect(status).toBe('failed');

  let resumed: Record<string, unknown> = {};
  scriptAssistant(async call => {
    resumed = await call('runResume', { run: id });
  });
  await chat.type('go on with the failed run');
  expect(resumed).toMatchObject({ ok: true });
  await waitFor(async () => (await runOf('fails-once')).status === 'completed', 'the resumed run');
  await chat.settled();
  expect(await runsOf('fails-once')).toHaveLength(1);
}, 60_000);

test('on the web, a chat without a project starts a run in the project it names and stays without one', async () => {
  const chat = await openChat();
  await getDatabase().query(
    'UPDATE remote_agent_conversations SET codebase_id = NULL WHERE platform_conversation_id = $1',
    [WEB]
  );
  const started = await chat.start('clean-wt', 'web');
  expect(started).toMatchObject({ ok: true, status: 'admitted' });
  await chat.settled();
  expect(resultCard(chat.sent, String(started.runId))).toMatchObject({
    to: WEB,
    text: expect.stringContaining('clean-done'),
  });
  expect(sentTo(chat, WEB, 'Done as asked.')).toBeDefined();
  expect((await conversationRow(WEB)).codebase_id).toBeNull();
  const { rows } = await getDatabase().query(
    'SELECT codebase_id FROM remote_agent_workflow_runs WHERE id = $1',
    [String(started.runId)]
  );
  expect(rows).toEqual([{ codebase_id: chat.codebaseId }]);
}, 60_000);

test('after a start that is refused or fails in another project, the thread keeps its project and worktree', async () => {
  const second = join(chatStartPaths().root, 'second');
  await mkdir(join(second, '.archon', 'workflows'), { recursive: true });
  await writeFile(join(second, '.archon', 'workflows', 'next.yaml'), NEXT);
  initGitProject(second);
  const { id: secondId } = await createCodebase({ name: 'second', default_cwd: second });
  const { id: legacyId } = await createCodebase({
    name: 'legacy',
    default_cwd: join(chatStartPaths().root, 'legacy'),
  });
  // As an older version stored it: a path that is not absolute.
  await getDatabase().query('UPDATE remote_agent_codebases SET default_cwd = $1 WHERE id = $2', [
    'repos/legacy',
    legacyId,
  ]);
  const chat = await openChat();
  await chat.start('clean-wt');
  await chat.settled();
  const bound = await conversationRow(THREAD);
  expect(bound.isolation_env_id).not.toBeNull();

  const unknown = { workflow: 'not-there', project: 'second', message: 'go' };
  let refused: Record<string, unknown> = {};
  let failure: unknown;
  scriptAssistant(async call => {
    refused = await call('runStart', unknown);
    await call('runStart', { ...unknown, project: 'legacy' }).catch((error: unknown) => {
      failure = error;
    });
  });
  await chat.type('run it on second, then on legacy');
  expect(refused).toMatchObject({ ok: false, refusal: { code: 'unknown_workflow' } });
  expect(String(failure)).toContain('not absolute');
  expect(await conversationRow(THREAD)).toEqual(bound);

  // Called at once: the refusal of the first must not undo the move of the second.
  let both: Record<string, unknown>[] = [];
  scriptAssistant(async call => {
    both = await Promise.all([
      call('runStart', unknown),
      call('runStart', { ...unknown, workflow: 'next' }),
    ]);
  });
  await chat.type('run both on second');
  expect(both).toMatchObject([{ ok: false }, { ok: true }]);
  expect((await conversationRow(THREAD)).codebase_id).toBe(secondId);
  await chat.settled();
}, 60_000);
