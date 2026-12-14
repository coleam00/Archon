import { describe, test, expect, mock } from 'bun:test';
import { join } from 'node:path';
import { getArchonWorkspacesPath } from '@archon/paths';
import type {
  AttentionQueueItem,
  AttentionQueueItemWithoutRun,
} from '@archon/workflows/attention-queue';
import { heldRunOf } from '@archon/workflows/attention-queue';
import { projectRef } from '@archon/workflows/project-ref';
import { askQueueItem } from '@archon/workflows/queue-items-without-run';
import type { StartReceiptInspection } from '@archon/workflows/resource-start-store';
import type { StoredItemAsk } from '@archon/workflows/schemas/item-ask';
import type { SourceReceiptAcceptance } from '@archon/workflows/schemas/resource-start';
import { labeledAttentionWait, type IWorkflowStore } from '@archon/workflows/store';
import type { WorkflowRun } from '@archon/workflows/schemas/workflow-run';
import {
  authorizeRunAction,
  RunActionForbiddenError,
  type RunActor,
} from '../operations/run-authorization';
import type { WorkflowOperations } from '../operations/workflow-operations';
import { buildAttentionTool, type AttentionToolContext } from './attention-tool';

const operator: RunActor = { kind: 'operator' };
const WEB = {
  id: 'cb-web',
  name: 'acme/web',
  default_cwd: '/repos/web',
  repository_url: null,
  kind: 'repo' as const,
};
const API = {
  id: 'cb-api',
  name: 'acme/api',
  default_cwd: '/repos/api',
  repository_url: null,
  kind: 'repo' as const,
};

function pausedRun(
  id: string,
  codebase: typeof WEB,
  metadata: WorkflowRun['metadata']
): WorkflowRun {
  return {
    origin: { conversationId: 'conv-1' },
    id,
    workflow_name: 'deliver',
    status: 'paused',
    active_phase_started_at: null,
    started_at: new Date('2026-06-01T00:00:00.000Z'),
    completed_at: null,
    metadata,
    codebase_id: codebase.id,
    conversation_id: 'conv-1',
    parent_conversation_id: null,
    outcome: null,
    completed_outcome: null,
    user_message: 'Run the workflow',
    last_activity_at: new Date('2026-06-01T00:00:00.000Z'),
    working_path: null,
    user_id: null,
    parent_run_id: null,
    adopted_from_run_id: null,
    output_root: join(getArchonWorkspacesPath(), ...codebase.name.split('/')),
    checkout_baseline: null,
    files_retired_at: null,
    item_id: null,
  };
}

const ask = (pauseId: string, waitingSince: string): WorkflowRun['metadata'] => ({
  wait: {
    owner: 'node',
    nodeId: 'ask',
    kind: 'attention',
    waitingSince,
    message: 'Merge this pull request?',
    pauseId,
    form: 'select',
    options: [{ id: 'merge' }, { id: 'return' }],
    recommendation: { option: 'merge', why: 'Review is ready.' },
  },
});

const webAsk = pausedRun(
  '00000000-0000-4000-8000-000000000014',
  WEB,
  ask('pause-web', '2026-06-02T10:00:00.000Z')
);
const apiAsk = pausedRun(
  '00000000-0000-4000-8000-000000000010',
  API,
  ask('pause-api', '2026-06-01T10:00:00.000Z')
);
const webGate = pausedRun('00000000-0000-4000-8000-000000000011', WEB, {
  approval: { nodeId: 'review', pauseId: 'pause-gate', message: 'Ship it?' },
});

function harness(
  runs: WorkflowRun[],
  codebaseId: string | null = null,
  actor: RunActor = operator,
  itemsWithoutRun: AttentionQueueItemWithoutRun[] = [],
  asks: StoredItemAsk[] = [],
  /** A start the settling answer writes, and how it reads back. */
  start?: { accepted: SourceReceiptAcceptance; inspected: StartReceiptInspection }
) {
  const byId = new Map(runs.map(run => [run.id, run]));
  const answerItemAsk = mock<IWorkflowStore['answerItemAsk']>(async input => {
    const stored = asks.find(candidate => candidate.id === input.askId);
    if (stored === undefined) return { kind: 'not_found' };
    return {
      kind: 'closed',
      ask: stored,
      settled: true,
      startReceipts: start === undefined ? [] : [start.accepted],
    };
  });
  const queue: AttentionToolContext['queue'] = {
    store: {
      listAttentionQueueRows: async () => [...byId.values()],
      getWorkflowRun: async id => byId.get(id) ?? null,
      getWorkflowRunForAttention: async id => byId.get(id) ?? null,
      getCodebase: async id => [WEB, API].find(codebase => codebase.id === id) ?? null,
      getItem: async () => null,
      getItemPriority: async () => null,
      listEventsForRuns: async () => new Map(),
      getItemAsk: async id => asks.find(candidate => candidate.id === id) ?? null,
      getStartReceipt: async () => start?.inspected ?? null,
      answerItemAsk,
      withdrawItemAsk: async () => {
        throw new Error('not used');
      },
      withdrawItemWaits: async () => {
        throw new Error('not used');
      },
      // The store's own commit rule, over the in-memory runs.
      labelAttentionWait: async (id, write) => {
        const run = byId.get(id);
        const wait = run === undefined ? undefined : labeledAttentionWait(run, write);
        if (run === undefined || wait === undefined) return { labeled: false };
        byId.set(id, { ...run, metadata: { ...run.metadata, wait } });
        return { labeled: true, wait };
      },
    },
    branchOf: async () => null,
    itemsWithoutRun: async () => itemsWithoutRun,
  };
  const answerWorkflow = mock<WorkflowOperations['answerWorkflow']>(async () => {
    throw new Error('the tool reads no result of an answer');
  });
  answerWorkflow.mockImplementation((async () => ({})) as never);
  const respondToWorkflow = mock<WorkflowOperations['respondToWorkflow']>(
    (async () => ({})) as never
  );
  const ctx: AttentionToolContext = {
    actor,
    operations: {
      answerWorkflow,
      respondToWorkflow,
      // The real rule, with no admin: an operator, or the user who started the run.
      assertRunActionAllowed: async (run, by, action) => {
        if (!authorizeRunAction(by, run.user_id, undefined))
          throw new RunActionForbiddenError(action, run.user_id);
      },
    },
    queue,
    resolveProject: async spec => {
      const codebase = [WEB, API].find(each => each.id === spec || each.name === spec);
      if (codebase === undefined) throw new Error(`No project matches '${spec}'.`);
      return projectRef(codebase.name, codebase);
    },
    codebaseId,
  };
  return {
    tool: buildAttentionTool(ctx),
    answerWorkflow,
    respondToWorkflow,
    answerItemAsk,
    store: queue.store,
  };
}

/** The items a list result carries: the JSON block between its count line and the answer guide. */
function listed(out: string): AttentionQueueItem[] {
  return JSON.parse(
    out.slice(out.indexOf('\n['), out.indexOf('\nAnswer an item'))
  ) as AttentionQueueItem[];
}

describe('attention tool', () => {
  test('a stalled run takes no answer, and the refusal says what is open and what to do', async () => {
    const stalled: WorkflowRun = {
      ...pausedRun('00000000-0000-4000-8000-000000000013', WEB, {
        tool_call_attention: [
          {
            streamId: 'stream',
            nodeId: 'inspect',
            provider: 'codex',
            toolCallId: 'call-1',
            name: 'shell',
            title: 'find / -name zod',
            startedAt: '2026-06-01T10:00:00.000Z',
            lastProgressAt: '2026-06-01T10:00:00.000Z',
            raisedAt: '2026-06-01T10:30:00.000Z',
            thresholdMs: 1_800_000,
          },
        ],
      }),
      status: 'running',
    };
    const { tool, answerWorkflow } = harness([stalled]);
    const [item] = listed(await tool.handler({ action: 'list' }));
    expect(item?.kind).toBe('stalled');
    const out = await tool.handler({
      action: 'answer',
      item: item?.ref ?? '',
      choose: '["approve"]',
    });
    expect(out).toContain('takes no answer');
    expect(out).toContain('find / -name zod');
    expect(out).toContain('archon workflow end-turn 00000000-0000-4000-8000-000000000013');
    expect(answerWorkflow).not.toHaveBeenCalled();

    const denied = harness([{ ...stalled, user_id: 'user-2' }], null, {
      kind: 'user',
      userId: 'user-1',
    });
    // The list offers only what the user may answer; the item itself reads for anyone, and a
    // stall takes no answer whoever asks.
    const listedToThem = await denied.tool.handler({ action: 'list' });
    expect(listedToThem).not.toContain('find / -name zod');
    expect(
      await denied.tool.handler({ action: 'answer', item: item?.ref ?? '', choose: '["approve"]' })
    ).toContain('takes no answer');
    expect(denied.answerWorkflow).not.toHaveBeenCalled();
  });

  test('a chat without a project lists every project, oldest first, as the queue describes each item', async () => {
    const { tool } = harness([webAsk, apiAsk, webGate]);
    const items = listed(await tool.handler({ action: 'list' }));

    expect(items.map(item => heldRunOf(item)?.id)).toEqual([
      '00000000-0000-4000-8000-000000000010',
      '00000000-0000-4000-8000-000000000014',
      '00000000-0000-4000-8000-000000000011',
    ]);
    expect(items[0]).toMatchObject({
      kind: 'attention',
      run: { id: '00000000-0000-4000-8000-000000000010', occurrence: 'pause-api' },
      message: 'Merge this pull request?',
      form: 'select',
      options: [{ id: 'merge' }, { id: 'return' }],
      recommendation: { option: 'merge', why: 'Review is ready.' },
      project: { codebaseId: API.id, name: API.name },
    });
    expect(items[2]).toMatchObject({
      kind: 'awaiting_response',
      run: { occurrence: 'pause-gate' },
    });
    // Each item carries the reference an answer names it by.
    expect(items.map(item => item.ref)).toEqual([
      '00000000-0000-4000-8000-000000000010:pause-api',
      '00000000-0000-4000-8000-000000000014:pause-web',
      '00000000-0000-4000-8000-000000000011:pause-gate',
    ]);
  });

  test("a project chat lists its own project unless asked for 'all' or another project", async () => {
    const { tool } = harness([webAsk, apiAsk], WEB.id);

    expect(listed(await tool.handler({ action: 'list' })).map(i => heldRunOf(i)?.id)).toEqual([
      '00000000-0000-4000-8000-000000000014',
    ]);
    expect(
      listed(await tool.handler({ action: 'list', project: 'all' })).map(i => heldRunOf(i)?.id)
    ).toEqual(['00000000-0000-4000-8000-000000000010', '00000000-0000-4000-8000-000000000014']);
    expect(
      listed(await tool.handler({ action: 'list', project: API.name })).map(i => heldRunOf(i)?.id)
    ).toEqual(['00000000-0000-4000-8000-000000000010']);
  });

  test('a padded project selector reaches the resolver as typed and selects nothing', async () => {
    const { tool } = harness([webAsk, apiAsk], WEB.id);
    const out = await tool.handler({ action: 'list', project: ` ${API.id} ` });
    expect(out).toContain(`No project matches ' ${API.id} '`);
    expect(out).not.toContain('00000000-0000-4000-8000-000000000010');
  });

  test('a list shows a user only the items they may answer, and counts the rest', async () => {
    const mine = { ...webAsk, user_id: 'user-1' };
    const theirs = { ...apiAsk, user_id: 'user-2' };
    const { tool } = harness([mine, theirs], null, { kind: 'user', userId: 'user-1' });
    const out = await tool.handler({ action: 'list' });

    expect(listed(out).map(item => heldRunOf(item)?.id)).toEqual([
      '00000000-0000-4000-8000-000000000014',
    ]);
    expect(out).not.toContain('00000000-0000-4000-8000-000000000010');
    expect(out).toContain(
      '1 more item(s) in every project are not listed: their run is one only the user who started it'
    );
  });

  test("a user who may not answer for an item's run is refused, and records nothing", async () => {
    const theirs = { ...apiAsk, user_id: 'user-2' };
    const { tool, answerWorkflow } = harness([theirs], null, { kind: 'user', userId: 'user-1' });
    const out = await tool.handler({
      action: 'answer',
      item: '00000000-0000-4000-8000-000000000010:pause-api',
      choose: '["merge"]',
    });
    expect(out).toContain(
      "You may not act on item '00000000-0000-4000-8000-000000000010:pause-api'"
    );
    expect(answerWorkflow).not.toHaveBeenCalled();
  });

  test("a user who may not act for an item's run is refused a label write, and nothing changes", async () => {
    const theirs = { ...apiAsk, user_id: 'user-2' };
    const { tool, store } = harness([theirs], null, { kind: 'user', userId: 'user-1' });
    const out = await tool.handler({
      action: 'label',
      item: '00000000-0000-4000-8000-000000000010:pause-api',
      set: '{"class":"ci"}',
    });
    expect(JSON.parse(out.split('\n').at(-1) ?? '')).toMatchObject({
      ok: false,
      refusal: { code: 'not_permitted' },
    });
    const wait = (await store.getWorkflowRun('00000000-0000-4000-8000-000000000010'))?.metadata
      ?.wait;
    expect(wait).toMatchObject({ pauseId: 'pause-api' });
    expect(wait).not.toHaveProperty('labels');
    expect(wait).not.toHaveProperty('revision');
  });

  test('one turn can answer several items, each pinned to the occurrence it was listed at', async () => {
    const { tool, answerWorkflow } = harness([webAsk, apiAsk]);
    await tool.handler({
      action: 'answer',
      item: '00000000-0000-4000-8000-000000000014:pause-web',
      recommended: true,
    });
    const out = await tool.handler({
      action: 'answer',
      item: '00000000-0000-4000-8000-000000000010:pause-api',
      choose: '["return"]',
      text: 'needs a test',
    });

    expect(answerWorkflow.mock.calls).toEqual([
      [
        '00000000-0000-4000-8000-000000000014',
        { recommended: true },
        operator,
        { via: 'attention_tool', expectedGate: { nodeId: 'ask', pauseId: 'pause-web' } },
      ],
      [
        '00000000-0000-4000-8000-000000000010',
        { choose: ['return'], text: 'needs a test' },
        operator,
        { via: 'attention_tool', expectedGate: { nodeId: 'ask', pauseId: 'pause-api' } },
      ],
    ]);
    // The result repeats the question, so the user sees what the answer went to.
    expect(out).toContain('> Merge this pull request?');
  });

  test('an answer for an occurrence the item has left is refused', async () => {
    const { tool, answerWorkflow } = harness([webAsk]);
    const out = await tool.handler({
      action: 'answer',
      item: '00000000-0000-4000-8000-000000000014:pause-earlier',
      choose: '["merge"]',
    });

    expect(out).toContain("'00000000-0000-4000-8000-000000000014:pause-web'");
    expect(answerWorkflow).not.toHaveBeenCalled();
  });

  test('a reference that names nothing is refused without a lookup by guesswork', async () => {
    const { tool, answerWorkflow } = harness([webAsk]);
    const out = await tool.handler({
      action: 'answer',
      item: 'no-such-run:pause-web',
      choose: '["merge"]',
    });

    expect(out).toContain("nothing matches item 'no-such-run:pause-web'");
    expect(answerWorkflow).not.toHaveBeenCalled();
  });

  test('a label write sets and removes labels on the wait the ref names, as the list reads back', async () => {
    const { tool, answerWorkflow } = harness([webAsk]);
    const ref = '00000000-0000-4000-8000-000000000014:pause-web';
    // One label whose value reads like two: the JSON outcome keeps it one.
    const set = await tool.handler({
      action: 'label',
      item: ref,
      set: '{"class":"ci, urgency=high","team":"web"}',
    });
    expect(set.split('\n')).toEqual([
      `Labeled item '${ref}' (run 00000000-0000-4000-8000-000000000014) at revision 2.`,
      JSON.stringify({
        ok: true,
        ref,
        action: 'label',
        runId: '00000000-0000-4000-8000-000000000014',
        revision: 2,
        labels: { class: 'ci, urgency=high', team: 'web' },
      }),
    ]);
    const unset = await tool.handler({ action: 'label', item: ref, unset: '["team"]' });
    expect(JSON.parse(unset.split('\n').at(-1) ?? '')).toMatchObject({
      ok: true,
      revision: 3,
      labels: { class: 'ci, urgency=high' },
    });
    const [item] = listed(await tool.handler({ action: 'list' }));
    expect(item).toMatchObject({ ref, revision: 3, labels: { class: 'ci, urgency=high' } });
    expect(answerWorkflow).not.toHaveBeenCalled();
  });

  test('a label write with any field that does not decode is refused whole', async () => {
    const { tool } = harness([webAsk]);
    const ref = '00000000-0000-4000-8000-000000000014:pause-web';
    await tool.handler({ action: 'label', item: ref, set: '{"class":"ci"}' });
    for (const write of [
      { set: '', unset: '["class"]' },
      { set: 'ci', unset: '["class"]' },
      { set: '{"__proto__":"x","team":"web"}' },
      { set: '{"team":"web"}', text: 'stray' },
    ]) {
      const out = await tool.handler({ action: 'label', item: ref, ...write });
      expect(JSON.parse(out.split('\n').at(-1) ?? '')).toMatchObject({
        ok: false,
        refusal: { code: 'input_invalid' },
      });
    }
    const [item] = listed(await tool.handler({ action: 'list' }));
    expect(item).toMatchObject({ revision: 2, labels: { class: 'ci' } });
  });

  test('a gate item is answered with one declared decision', async () => {
    const { tool, respondToWorkflow, answerWorkflow } = harness([webGate]);
    const refused = await tool.handler({
      action: 'answer',
      item: '00000000-0000-4000-8000-000000000011:pause-gate',
      recommended: true,
    });
    expect(refused).toContain('no recommendation');

    await tool.handler({
      action: 'answer',
      item: '00000000-0000-4000-8000-000000000011:pause-gate',
      choose: '["approve"]',
      text: 'ship it',
    });
    expect(respondToWorkflow.mock.calls).toEqual([
      [
        '00000000-0000-4000-8000-000000000011',
        'approve',
        'ship it',
        operator,
        { via: 'attention_tool', expectedGate: { nodeId: 'review', pauseId: 'pause-gate' } },
      ],
    ]);
    expect(answerWorkflow).not.toHaveBeenCalled();
  });

  // An item no run holds and no run left has nobody whose rule could let anyone answer it.
  test('an item no run holds or left is counted, not listed, and takes no answer', async () => {
    const withoutRun: AttentionQueueItemWithoutRun = {
      kind: 'attention',
      ref: 'ask:1',
      project: null,
      priority: false,
      revision: 1,
      labels: {},
      pausedAt: '2026-06-03T10:00:00.000Z',
      message: 'Ship the fix?',
      form: 'approval',
      options: [{ id: 'approve' }, { id: 'reject' }],
    };
    const { tool, answerWorkflow, respondToWorkflow } = harness([webAsk], null, operator, [
      withoutRun,
    ]);
    const out = await tool.handler({ action: 'list' });

    expect(listed(out).map(item => item.ref)).toEqual([
      '00000000-0000-4000-8000-000000000014:pause-web',
    ]);
    expect(out).toContain('1 more item(s) in every project are not listed: no run holds them');
    expect(out).not.toContain('Ship the fix?');
    expect(
      await tool.handler({ action: 'answer', item: 'ask:1', choose: '["approve"]' })
    ).toContain("nothing matches item 'ask:1'");
    expect(answerWorkflow).not.toHaveBeenCalled();
    expect(respondToWorkflow).not.toHaveBeenCalled();
  });

  test('a failed observing run shows to whoever may act on it, and says how to clear it', async () => {
    const mine = { ...webGate, user_id: 'user-1' };
    const failed: AttentionQueueItemWithoutRun = {
      kind: 'run_failed',
      ref: `run-failed:${mine.id}`,
      project: null,
      priority: false,
      revision: 1,
      labels: {},
      pausedAt: null,
      failedIn: { runId: mine.id, workflow: 'inspect' },
      failed: { error: 'the provider refused the request' },
      checkout: null,
      restart: 'record',
      resumable: true,
    };
    const { tool } = harness([mine], null, { kind: 'user', userId: 'user-1' }, [failed]);
    expect(
      listed(await tool.handler({ action: 'list' })).find(item => item.kind === 'run_failed')
    ).toMatchObject({ failedIn: failed.failedIn, failed: failed.failed });
    const answered = await tool.handler({ action: 'answer', item: failed.ref, choose: '["x"]' });
    expect(answered).toContain('takes no answer');
    expect(answered).toContain(`archon workflow run --supersedes ${mine.id}`);
  });

  test("a stopped item's end command names the item's checkout and quotes its key", async () => {
    const mine = { ...webGate, user_id: 'user-1' };
    const stopped: AttentionQueueItemWithoutRun = {
      kind: 'stopped',
      ref: `stopped:${mine.id}`,
      project: null,
      item: { id: 'i-1', projectKey: 'acme/web', key: 'release 1' },
      priority: false,
      revision: 1,
      labels: {},
      pausedAt: null,
      stoppedIn: { runId: mine.id, workflow: 'build', outcome: null },
      summary: null,
      cancelled: true,
      checkout: '/srv/acme web',
    };
    const { tool } = harness([mine], null, operator, [stopped]);
    const answered = await tool.handler({ action: 'answer', item: stopped.ref, choose: '["x"]' });
    expect(answered).toContain('takes no answer');
    expect(answered).toContain('(build) was cancelled');
    // An item key is unique only within its project: the command ends it in its own.
    expect(answered).toContain(
      "archon workflow end --item 'release 1' --cwd '/srv/acme web' -- <reason>"
    );
  });

  // The install's due continuations are each a run's: an actor sees only their own.
  test('due continuations no waker resumes show an actor their own runs and the commands, and take no answer', async () => {
    const mine = { ...webGate, user_id: 'user-1' };
    const theirs = { ...apiAsk, user_id: 'user-2' };
    const wakeWith = ['archon workflow wake schedule install', 'archon serve'];
    const noWaker: AttentionQueueItemWithoutRun = {
      kind: 'no_waker',
      ref: 'no-waker',
      project: null,
      priority: false,
      revision: 1,
      labels: {},
      pausedAt: null,
      continuations: [mine, theirs].map(run => ({
        runId: run.id,
        workflow: run.workflow_name,
        project: null,
      })),
      lastPass: null,
      wakeWith,
    };
    const { tool, answerWorkflow, respondToWorkflow } = harness(
      [mine, theirs],
      null,
      { kind: 'user', userId: 'user-1' },
      [noWaker]
    );
    const shown = listed(await tool.handler({ action: 'list' })).find(
      item => item.kind === 'no_waker'
    );
    expect(shown).toMatchObject({
      continuations: [
        { runId: '00000000-0000-4000-8000-000000000011', workflow: 'deliver', project: null },
      ],
      wakeWith,
    });
    const answered = await tool.handler({ action: 'answer', item: 'no-waker', choose: '["x"]' });
    // The refusal reads the item whole, as every read does; only the list narrows it.
    expect(answered).toContain('archon workflow wake schedule install');
    expect(answerWorkflow).not.toHaveBeenCalled();
    expect(respondToWorkflow).not.toHaveBeenCalled();

    // Someone with no due run of their own is not offered the item in the list; by its ref
    // it still reads, and takes no answer.
    const other = harness([theirs], null, { kind: 'user', userId: 'user-1' }, [
      { ...noWaker, continuations: noWaker.continuations.slice(1) },
    ]);
    expect(await other.tool.handler({ action: 'list' })).not.toContain('no-waker');
    expect(
      await other.tool.handler({ action: 'answer', item: 'no-waker', choose: '["x"]' })
    ).toContain('It takes no answer');
  });

  // An ask a completed run left is held to that run's rule: its starter, or an admin.
  test("an ask a completed run left is listed and answered by the run's starter, and withheld from others", async () => {
    const left = {
      ...webAsk,
      id: '00000000-0000-4000-8000-000000000012',
      status: 'completed' as const,
      metadata: {},
      user_id: 'user-1',
    };
    const stored: StoredItemAsk = {
      id: 'a1',
      itemId: 'item-1',
      runId: '00000000-0000-4000-8000-000000000012',
      workflowName: 'plan',
      position: 0,
      ask: {
        question: 'Keep the flag?',
        context: 'Two readings.',
        options: [
          { id: 'keep', does: 'Keep it.', cost: 'One more flag.' },
          { id: 'drop', does: 'Drop it.', cost: 'Old configs break.' },
        ],
        recommendation: { option: 'keep', why: 'Nothing needs it gone.' },
        artifacts: [],
      },
      openedAt: '2026-06-03T10:00:00.000Z',
      closed: null,
    };
    const item = await askQueueItem(
      {
        getItem: async () => null,
        getItemPriority: async () => null,
        getWorkflowRun: async () => left,
        getCodebase: async () => WEB,
      },
      stored
    );
    const mine = harness([left], null, { kind: 'user', userId: 'user-1' }, [item], [stored]);
    expect(listed(await mine.tool.handler({ action: 'list' })).map(i => i.ref)).toEqual(['ask:a1']);
    expect(
      await mine.tool.handler({ action: 'answer', item: 'ask:a1', recommended: true })
    ).toContain('settled');
    expect(mine.answerItemAsk.mock.calls[0]?.[0]).toMatchObject({
      askId: 'a1',
      answer: { decision: 'keep', text: '' },
      via: 'attention_tool',
      by: { userId: 'user-1' },
    });

    const theirs = harness([left], null, { kind: 'user', userId: 'user-2' }, [item], [stored]);
    const out = await theirs.tool.handler({ action: 'list' });
    expect(out).not.toContain('Keep the flag?');
    expect(
      await theirs.tool.handler({ action: 'answer', item: 'ask:a1', choose: '["keep"]' })
    ).toContain("You may not act on item 'ask:a1'");
    expect(theirs.answerItemAsk).not.toHaveBeenCalled();
  });

  test('an answer that settles its set says which stage it started is not prepared yet', async () => {
    const left = {
      ...webAsk,
      id: '00000000-0000-4000-8000-000000000012',
      status: 'completed' as const,
      metadata: {},
    };
    const stored: StoredItemAsk = {
      id: 'a1',
      itemId: 'item-1',
      runId: '00000000-0000-4000-8000-000000000012',
      workflowName: 'plan',
      position: 0,
      ask: {
        question: 'Keep the flag?',
        context: 'Two readings.',
        options: [
          { id: 'keep', does: 'Keep it.', cost: 'One more flag.' },
          { id: 'drop', does: 'Drop it.', cost: 'Old configs break.' },
        ],
        recommendation: { option: 'keep', why: 'Nothing needs it gone.' },
        artifacts: [],
      },
      openedAt: '2026-06-03T10:00:00.000Z',
      closed: null,
    };
    const item = await askQueueItem(
      {
        getItem: async () => null,
        getItemPriority: async () => null,
        getWorkflowRun: async () => left,
        getCodebase: async () => WEB,
      },
      stored
    );
    const launch = {
      cwd: '/projects/web',
      workflowName: 'build',
      inputs: {},
      isolation: { kind: 'default' as const },
    };
    const receipt = {
      id: 'receipt-1',
      sourceInstanceId: 'build-after-answers',
      deliveryId: '00000000-0000-4000-8000-000000000012',
      contentDigest: 'digest',
      receivedAt: '2026-06-03T11:00:00.000Z',
      occurredAt: null,
      sourceActor: null,
    };
    const binding = {
      bindingId: 'build',
      bindingRevision: null,
      hostId: 'factory-host',
      runAsUserId: 'factory-operator',
      resource: 'build',
      overlap: 'queue' as const,
      launch,
    };
    const accepted: SourceReceiptAcceptance = { outcome: 'matched', bindings: [binding], receipt };
    const inspected: StartReceiptInspection = {
      ...receipt,
      itemKey: 'issue-1',
      retries: null,
      outcome: 'matched',
      reason: null,
      bindings: [
        {
          receiptId: 'receipt-1',
          bindingId: 'build',
          bindingRevision: null,
          hostId: 'factory-host',
          status: 'pending',
          ownerId: null,
          error: null,
          forgeRefusal: null,
          intent: binding,
          requestStatus: null,
          disposition: null,
        },
      ],
    };
    const { tool } = harness([left], null, operator, [item], [stored], { accepted, inspected });
    const out = await tool.handler({ action: 'answer', item: 'ask:a1', recommended: true });
    expect(out).toContain('the set is settled');
    expect(out).toContain('The bound stage build waits for host factory-host to prepare it');
  });
});
