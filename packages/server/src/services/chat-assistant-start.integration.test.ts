/**
 * A run the chat assistant starts or resumes through its tools, end to end on this server: the
 * real chat turn, operator table, drain, engine and SQLite of the chat-start harness, with a
 * scripted provider in the model's place.
 */
import { afterEach, beforeEach, expect, test } from 'bun:test';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createCodebase } from '@archon/core/db/codebases';
import { getDatabase } from '@archon/core/db/connection';
import { createSqlWorkflowOperations } from '@archon/core/workflows/sql-host';
import { clearRegistry, getRegistration, registerProvider } from '@archon/providers/registry';
import type { IAgentProvider, NativeTool } from '@archon/providers/types';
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
  sentTo,
  THREAD,
  useChatStartFixture,
  WEB,
} from '../test/chat-start-harness';

useChatStartFixture();

type Call = (tool: string, input: Record<string, unknown>) => Promise<Record<string, unknown>>;
/** What the assistant does in its next reply. */
let reply: (call: Call) => Promise<void>;

beforeEach(() => {
  const claude = getRegistration('claude');
  const scripted: IAgentProvider = {
    getType: () => 'claude',
    getCapabilities: () => claude.capabilities,
    listModels: () => Promise.reject(new Error('the chat asks for no model list')),
    checkCredential: () => Promise.reject(new Error('the chat checks no credential')),
    async *sendQuery(_prompt, _cwd, _session, options) {
      const tools: readonly NativeTool[] = options?.nativeTools ?? [];
      // A query without the chat's tools is the one that titles the conversation.
      if (tools.length > 0)
        await reply(async (name, input) => {
          const tool = tools.find(candidate => candidate.name === name);
          if (tool === undefined) throw new Error(`the turn has no ${name} tool`);
          return JSON.parse(await tool.handler(input)) as Record<string, unknown>;
        });
      yield { type: 'agent_message_chunk', text: 'Done as asked.' };
      yield { type: 'result', sessionId: 'session-1' };
    },
  };
  clearRegistry();
  registerProvider({ ...claude, factory: () => scripted });
});
afterEach(clearRegistry);

test('beside a paused run the assistant starts a new one, and resumes the paused one only by its id', async () => {
  const chat = await openChat();
  await chat.type('/workflow run gated first task');
  const { id: old } = await runOf('gated');
  await paused(old, 'review');

  let started: Record<string, unknown> = {};
  reply = async call => {
    started = await call('runStart', {
      workflow: 'gated',
      project: 'project',
      message: 'another task',
    });
  };
  await chat.type('fix something else');
  // The thread keeps one checkout, which the paused run holds.
  expect(started).toMatchObject({ ok: true, status: 'queued' });
  expect(chat.started.map(start => start.runId)).toEqual([old, String(started.runId)]);
  expect(sentTo(chat, THREAD, String(started.runId))?.text).toContain(old);
  expect(await runsOf('gated')).toMatchObject([{ id: old, status: 'paused' }]);

  const question = (await posted(chat, THREAD, 'Approve the plan?')).text;
  const ref = /--ref (\S+)/.exec(question)?.[1];
  const replies: Record<string, unknown>[] = [];
  reply = async call => {
    replies.push(await call('attentionAnswer', { ref, choose: ['approve'] }));
    replies.push(await call('runResume', { run: old }));
  };
  await chat.type('approve the first one and go on with it');
  expect(replies).toMatchObject([{ ok: true }, { ok: true }]);
  await paused(old, 'ask');
  expect(chat.started).toHaveLength(2);

  await chat.settled();
  await createSqlWorkflowOperations().abandonWorkflow(old, { kind: 'user', userId: chat.userId });
}, 60_000);

test('on the web, a workflow with a worktree of its own starts at once and its result reaches the chat', async () => {
  const chat = await openChat();
  let started: Record<string, unknown> = {};
  reply = async call => {
    started = await call('runStart', { workflow: 'clean-wt', project: 'project', message: 'go' });
  };
  await chat.type('run clean-wt', 'web');
  expect(started).toMatchObject({ ok: true, status: 'admitted' });
  await chat.settled();
  expect(resultCard(chat.sent, String(started.runId))).toMatchObject({
    to: WEB,
    text: expect.stringContaining('clean-done'),
  });
  expect(sentTo(chat, WEB, 'Done as asked.')).toBeDefined();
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
  await chat.type('/workflow run clean-wt');
  await chat.settled();
  const bound = await conversationRow(THREAD);
  expect(bound.isolation_env_id).not.toBeNull();

  const unknown = { workflow: 'not-there', project: 'second', message: 'go' };
  let refused: Record<string, unknown> = {};
  let failure: unknown;
  reply = async call => {
    refused = await call('runStart', unknown);
    await call('runStart', { ...unknown, project: 'legacy' }).catch((error: unknown) => {
      failure = error;
    });
  };
  await chat.type('run it on second, then on legacy');
  expect(refused).toMatchObject({ ok: false, refusal: { code: 'unknown_workflow' } });
  expect(String(failure)).toContain('not absolute');
  expect(await conversationRow(THREAD)).toEqual(bound);

  // Called at once: the refusal of the first must not undo the move of the second.
  let both: Record<string, unknown>[] = [];
  reply = async call => {
    both = await Promise.all([
      call('runStart', unknown),
      call('runStart', { ...unknown, workflow: 'next' }),
    ]);
  };
  await chat.type('run both on second');
  expect(both).toMatchObject([{ ok: false }, { ok: true }]);
  expect((await conversationRow(THREAD)).codebase_id).toBe(secondId);
  await chat.settled();
}, 60_000);
