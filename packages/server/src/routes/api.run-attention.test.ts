import {
  mockGetWorkflowRun,
  mockGetUserById,
  mockObserveRunOwner,
  mockListAttentionQueueRows,
  mockListWorkflowEvents,
  mockGetConversationById,
  mockFindLatestEnvironment,
  mockGetItemRuns,
  mockListItemsInWindow,
  mockListEventsForRuns,
  mockListCodebaseClaims,
  mockGetItemAsk,
  mockGetItem,
  mockListOpenItemAsks,
  mockAnswerItemAsk,
  mockAnswerAttentionWait,
  mockWithdrawItemAsk,
  setSessionUserId,
  MOCK_RUNNING_RUN,
  makeDashboardWorkflowRun,
  makeApp,
  mockLogger,
  TEST_WORKTREE,
} from '../test/api-workflow-runs-harness';
import { afterEach, beforeEach, describe, test, expect, mock, spyOn } from 'bun:test';
import * as unfinishedRuns from '@archon/core/db/unfinished-runs';
import { heldRunOf, isHeldByRun } from '@archon/workflows/attention-queue';
import { attentionItemWithoutRunLines } from '@archon/workflows/attention-text';
import { itemReadSchema } from '@archon/workflows/item-read';
import { itemWindowSchema } from '@archon/workflows/item-window';
import { unknownProjectRefusal } from '@archon/core/operations/run-target';
import type { StoredItemAsk } from '@archon/workflows/schemas/item-ask';
import type {
  WorkflowAttentionWaitContext,
  WorkflowRun,
} from '@archon/workflows/schemas/workflow-run';
import {
  workflowRunSchema as apiWorkflowRunSchema,
  runsNeedingAttentionResponseSchema,
  workflowRunDetailSchema,
} from './schemas/workflow.schemas';

test('the attention endpoint and detail expose the shared projection with wire dates', async () => {
  const run: WorkflowRun = {
    ...MOCK_RUNNING_RUN,
    status: 'paused',
    metadata: {
      wait: {
        owner: 'node',
        nodeId: 'hold',
        kind: 'attention',
        waitingSince: '2026-10-12T00:00:00.000Z',
        message: 'Rotate key',
        pauseId: 'p1',
      },
    },
  };
  mockListAttentionQueueRows.mockImplementationOnce(async () => [makeDashboardWorkflowRun(run)]);
  mockGetWorkflowRun.mockImplementation(async () => run);
  const { app } = makeApp();
  const list = await app.request('/api/runs/attention');
  expect(list.status).toBe(200);
  const body = runsNeedingAttentionResponseSchema.parse(await list.json());
  expect(body.runs[0]?.attention).toEqual({
    kind: 'attention',
    runId: run.id,
    nodeId: 'hold',
    occurrence: 'p1',
    ref: `${run.id}:p1`,
    message: 'Rotate key',
    form: 'message',
    options: [],
  });
  mockListWorkflowEvents.mockResolvedValueOnce([]);
  mockGetConversationById.mockResolvedValueOnce(null);
  const detail = await app.request(`/api/workflows/runs/${run.id}`);
  mockGetWorkflowRun.mockImplementation(async () => null);
  expect(detail.status).toBe(200);
  const detailBody = (await detail.json()) as { run: unknown };
  expect(apiWorkflowRunSchema.parse(detailBody.run).attention).toEqual(body.runs[0]?.attention);
});

test("the run detail lists the run's own attention items, as the attention list serves them", async () => {
  const wait = { nodeId: 'build', resumeAt: '2026-10-12T01:00:00.000Z', pauseId: 'p1' };
  const run: WorkflowRun = {
    ...MOCK_RUNNING_RUN,
    status: 'paused',
    metadata: {
      wait: { ...wait, owner: 'node', kind: 'quota', waitingSince: '2026-10-12T00:00:00.000Z' },
      continuation_given_up: {
        reason: 'checkout_gone',
        at: '2026-10-12T02:00:00.000Z',
        attempts: 1,
        path: '/gone',
        cursor: { ...wait, kind: 'wait' },
      },
    },
  };
  const { app } = makeApp();
  const detailOf = async (read: WorkflowRun) => {
    mockGetWorkflowRun.mockImplementation(async () => read);
    mockListWorkflowEvents.mockResolvedValueOnce([]);
    const response = await app.request(`/api/workflows/runs/${read.id}`);
    expect(response.status).toBe(200);
    return workflowRunDetailSchema.parse(await response.json()).run;
  };
  try {
    mockListAttentionQueueRows.mockImplementationOnce(async () => [makeDashboardWorkflowRun(run)]);
    mockGetWorkflowRun.mockImplementation(async () => run);
    const body = (await (await app.request('/api/runs/attention')).json()) as { runs: unknown[] };
    // Read before parsing, which drops a field the schema does not declare.
    expect(body.runs).toHaveLength(1);
    expect(body.runs[0]).not.toHaveProperty('attention_items');
    const list = runsNeedingAttentionResponseSchema.parse(body);
    const listed = list.items.filter(item => heldRunOf(item)?.id === run.id);
    expect(listed).toMatchObject([{ kind: 'unreadable', reason: 'continuation_given_up' }]);

    const detail = await detailOf(run);
    expect(detail.attention_items).toEqual(listed);
    // What the row's pause is stays what it was.
    expect(detail.attention).toMatchObject({ kind: 'usage_limit', nodeId: 'build' });
    expect((await detailOf(MOCK_RUNNING_RUN)).attention_items).toEqual([]);

    // The owner it reports gone is the one its items are judged by, observed once.
    mockObserveRunOwner.mockClear();
    mockObserveRunOwner.mockImplementationOnce(async () => 'unreachable');
    const lost = await detailOf(MOCK_RUNNING_RUN);
    expect(lost.owner_observation).toBe('unreachable');
    expect(lost.attention_items).toMatchObject([{ kind: 'owner_lost' }]);
    expect(mockObserveRunOwner).toHaveBeenCalledTimes(1);
  } finally {
    mockGetWorkflowRun.mockImplementation(async () => null);
  }
});

describe('the attention queue over HTTP', () => {
  const waitFor = (id: string, labels: Record<string, string>): WorkflowAttentionWaitContext => ({
    owner: 'node',
    nodeId: 'ask',
    kind: 'attention',
    waitingSince: '2026-10-14T00:00:00.000Z',
    message: 'CI is red. Retry?',
    pauseId: `pause-${id}`,
    form: 'approval',
    labels,
  });
  const attentionRun = (id: string, labels: Record<string, string>): WorkflowRun => ({
    ...MOCK_RUNNING_RUN,
    id,
    status: 'paused',
    metadata: { wait: waitFor(id, labels) },
  });
  const other = attentionRun('run-other', { ci: 'other' });
  const pr = attentionRun('run-pr', { ci: 'pr' });

  test('a stalled run is an item with its text, and no paused row to answer', async () => {
    const stalled: WorkflowRun = {
      ...MOCK_RUNNING_RUN,
      id: 'run-stalled',
      metadata: {
        tool_call_attention: [
          {
            streamId: 'stream',
            nodeId: 'inspect',
            provider: 'codex',
            toolCallId: 'call-1',
            name: 'shell',
            title: 'find / -name zod',
            startedAt: '2026-12-07T02:30:00.000Z',
            lastProgressAt: '2026-12-07T02:36:00.000Z',
            raisedAt: '2026-12-07T03:06:00.000Z',
            thresholdMs: 1_800_000,
          },
        ],
      },
    };
    mockListAttentionQueueRows.mockImplementationOnce(async () => [
      makeDashboardWorkflowRun(stalled),
    ]);
    const { app } = makeApp();
    const list = await app.request('/api/runs/attention');
    const body = runsNeedingAttentionResponseSchema.parse(await list.json());
    expect(body.items).toMatchObject([
      { kind: 'stalled', run: { id: 'run-stalled', node: 'inspect' }, calls: [{ name: 'shell' }] },
    ]);
    expect(body.runs).toEqual([]);
    expect(body.lines[body.items[0]?.ref ?? '']?.join('\n')).toContain(
      'archon workflow end-turn --run run-stalled'
    );
    // The list's refusal comes from the one "may answer" rule: a stall takes no answer, for
    // anyone, before any run's permission is asked.
    expect(body.answerRefusals[body.items[0]?.ref ?? '']).toBe('This item takes no answer.');

    // A process that died mid-call leaves the stall: only its `owner_lost` item shows the run.
    mockListAttentionQueueRows.mockImplementationOnce(async () => [
      makeDashboardWorkflowRun(stalled),
    ]);
    const unfinished = spyOn(unfinishedRuns, 'listUnfinishedRuns').mockResolvedValue([stalled]);
    mockObserveRunOwner.mockImplementationOnce(async () => 'unreachable');
    try {
      const gone = runsNeedingAttentionResponseSchema.parse(
        await (await makeApp().app.request('/api/runs/attention')).json()
      );
      expect(gone.items.map(item => item.kind)).toEqual(['owner_lost']);
      expect(gone.runs).toEqual([]);
    } finally {
      unfinished.mockRestore();
    }
  });

  test('a paused parent whose owner is gone is one item, with no row to answer beside it', async () => {
    const parent: WorkflowRun = {
      ...MOCK_RUNNING_RUN,
      id: 'run-parent',
      status: 'paused',
      metadata: {
        wait: {
          kind: 'children',
          owner: 'node',
          nodeId: 'parts',
          pauseId: 'c1',
          waitingSince: '2026-10-14T00:00:00.000Z',
          childRunIds: ['run-child'],
        },
      },
    };
    mockListAttentionQueueRows.mockImplementationOnce(async () => [
      makeDashboardWorkflowRun(parent),
    ]);
    mockGetWorkflowRun.mockImplementation(async id =>
      id === 'run-child'
        ? // Finished: a parent paused on an unfinished sub-run is not listed, the sub-run is.
          { ...MOCK_RUNNING_RUN, id, parent_run_id: parent.id, status: 'completed' }
        : id === parent.id
          ? parent
          : null
    );
    const unfinished = spyOn(unfinishedRuns, 'listUnfinishedRuns').mockResolvedValue([parent]);
    mockObserveRunOwner.mockImplementationOnce(async () => 'unreachable');
    try {
      const body = runsNeedingAttentionResponseSchema.parse(
        await (await makeApp().app.request('/api/runs/attention')).json()
      );
      expect(body.items).toMatchObject([{ kind: 'owner_lost', run: { id: 'run-parent' } }]);
      expect(body.runs).toEqual([]);
    } finally {
      unfinished.mockRestore();
      mockGetWorkflowRun.mockImplementation(async () => null);
    }
  });

  test('a quiet sub-run on another host is served with the text that says what to do', async () => {
    const parent: WorkflowRun = {
      ...MOCK_RUNNING_RUN,
      id: 'run-parent',
      status: 'paused',
      metadata: {
        wait: {
          kind: 'children',
          owner: 'node',
          nodeId: 'parts',
          pauseId: 'c1',
          waitingSince: '2026-10-14T00:00:00.000Z',
          childRunIds: ['run-child'],
        },
      },
    };
    const child: WorkflowRun = {
      ...MOCK_RUNNING_RUN,
      id: 'run-child',
      parent_run_id: parent.id,
      started_at: new Date('2026-10-14T00:00:00.000Z'),
      last_activity_at: new Date('2026-10-14T00:00:00.000Z'),
      metadata: { execution_owner: { host: 'other-host', pid: 7 } },
    };
    mockGetWorkflowRun.mockImplementation(async id => (id === parent.id ? parent : null));
    const unfinished = spyOn(unfinishedRuns, 'listUnfinishedRuns').mockResolvedValue([child]);
    try {
      const body = runsNeedingAttentionResponseSchema.parse(
        await (await makeApp().app.request('/api/runs/attention')).json()
      );
      expect(body.items).toMatchObject([
        { kind: 'owner_elsewhere', run: { id: 'run-child', parentRunId: 'run-parent' } },
      ]);
      expect(body.lines['run-child']?.join('\n')).toContain(
        'on other-host: archon workflow resume --run run-child'
      );
    } finally {
      unfinished.mockRestore();
      mockGetWorkflowRun.mockImplementation(async () => null);
    }
  });

  test('lists typed items with the console rows, filtered by label, and counts by label', async () => {
    mockListAttentionQueueRows.mockImplementation(async () => [
      makeDashboardWorkflowRun(other),
      makeDashboardWorkflowRun(pr),
    ]);
    mockFindLatestEnvironment.mockImplementation(async () => ({ branch_name: 'fix/ci' }));
    try {
      const { app } = makeApp();
      const list = await app.request('/api/runs/attention?label=ci%3Dother');
      expect(list.status).toBe(200);
      const body = runsNeedingAttentionResponseSchema.parse(await list.json());
      expect(body.items.map(item => heldRunOf(item)?.id)).toEqual(['run-other']);
      expect(body.runs.map(run => run.id)).toEqual(['run-other']);
      // A paused run's item is answered through its run, so it carries no lines.
      expect(body.lines).toEqual({});
      expect(body.items[0]).toMatchObject({
        kind: 'ask',
        ref: 'run-other:pause-run-other',
        form: 'approval',
        labels: { ci: 'other' },
        revision: 1,
        run: {
          id: 'run-other',
          occurrence: 'pause-run-other',
          fanOut: null,
          context: { workingPath: TEST_WORKTREE, branch: 'fix/ci' },
        },
      });

      const counts = await app.request('/api/runs/attention?countBy=label%3Aci');
      expect(await counts.json()).toEqual({
        counts: {
          by: 'label',
          key: 'ci',
          counts: [
            { value: 'other', count: 1 },
            { value: 'pr', count: 1 },
          ],
        },
      });
      expect((await app.request('/api/runs/attention?label=ci%3Dother&label=ci%3Dpr')).status).toBe(
        400
      );
      expect((await app.request('/api/runs/attention?sort=newest')).status).toBe(400);
      expect((await app.request('/api/runs/attention?sort=age&countBy=project')).status).toBe(400);
      // Open items have no answerer; that count reads events and is the CLI's.
      expect((await app.request('/api/runs/attention?countBy=answerer')).status).toBe(400);
    } finally {
      mockListAttentionQueueRows.mockReset();
      mockFindLatestEnvironment.mockReset();
    }
  });

  test('a project nothing matches is refused as the item routes refuse it: 404 unknown_project, 400 project_ambiguous, 500 when the codebases cannot be read', async () => {
    const { app } = makeApp();
    // A project key no codebase has is refused too: a mistyped key must not list as empty.
    for (const project of ['nowhere', 'acme/nowhere'])
      for (const countBy of ['', '&countBy=project']) {
        const response = await app.request(
          `/api/runs/attention?project=${encodeURIComponent(project)}${countBy}`
        );
        expect(response.status).toBe(404);
        const refusal = unknownProjectRefusal(project);
        expect(await response.json()).toEqual({ error: refusal.message, refusal });
      }

    const widgets = { id: 'widgets-id', name: 'widgets', default_cwd: '/r/w', storage_key: null };
    mockListCodebaseClaims.mockImplementationOnce(async () => [
      widgets,
      { ...widgets, id: 'twin-id' },
    ]);
    const ambiguous = await app.request('/api/runs/attention?project=widgets');
    expect(ambiguous.status).toBe(400);
    expect(await ambiguous.json()).toMatchObject({
      refusal: {
        code: 'project_ambiguous',
        candidates: [
          { id: 'widgets-id', name: widgets.name },
          { id: 'twin-id', name: widgets.name },
        ],
      },
    });

    mockListCodebaseClaims.mockImplementationOnce(async () => {
      throw new Error('database is locked');
    });
    const failed = await app.request('/api/runs/attention?project=nowhere');
    expect(failed.status).toBe(500);
    expect(await failed.json()).toEqual({ error: 'Failed to list runs needing attention' });
  });

  test('lists and reads each fan-out question by its child identity', async () => {
    const children = [0, 1].map(index => ({
      ...attentionRun(`00000000-0000-4000-8000-00000000000${index}`, {}),
      parent_run_id: 'questions-parent',
      metadata: {
        parent_node_id: 'answers',
        child_index: index,
        wait: waitFor(`00000000-0000-4000-8000-00000000000${index}`, {}),
      },
    }));
    mockListAttentionQueueRows.mockImplementation(async () =>
      children.map(makeDashboardWorkflowRun)
    );
    mockGetWorkflowRun.mockImplementation(async id => children.find(run => run.id === id) ?? null);
    try {
      const { app } = makeApp();
      const list = await app.request('/api/runs/attention');
      expect(list.status).toBe(200);
      const { items } = runsNeedingAttentionResponseSchema.parse(await list.json());
      expect(
        items.map(item => ({ runId: heldRunOf(item)?.id, fanOut: heldRunOf(item)?.fanOut }))
      ).toEqual(
        children.map((run, index) => ({
          runId: run.id,
          fanOut: { parentRunId: 'questions-parent', nodeId: 'answers', index },
        }))
      );
      for (const item of items) {
        expect(item.kind).toBe('ask');
        // Each child reads by its own ref, the one read of a single item.
        const read = await app.request(`/api/attention/get?ref=${encodeURIComponent(item.ref)}`);
        expect(read.status).toBe(200);
        expect(await read.json()).toEqual({ item });
      }
    } finally {
      mockListAttentionQueueRows.mockReset();
      mockGetWorkflowRun.mockImplementation(async () => null);
    }
  });

  test('the run-scoped label route is gone: a well-formed write to it labels nothing', async () => {
    mockGetWorkflowRun.mockImplementation(async id => (id === other.id ? other : null));
    try {
      const response = await makeApp().app.request(`/api/runs/${other.id}/attention/labels`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ occurrence: `pause-${other.id}`, set: { class: 'ci' } }),
      });
      expect(response.status).toBe(404);
    } finally {
      mockGetWorkflowRun.mockImplementation(async () => null);
    }
  });
});

test('batch list and counts preserve degraded reports even when scope or labels exclude readable items', async () => {
  const run = makeDashboardWorkflowRun({
    ...MOCK_RUNNING_RUN,
    id: 'valid-wait',
    status: 'paused',
    metadata: {
      wait: {
        owner: 'node',
        nodeId: 'review',
        kind: 'attention',
        waitingSince: '2026-10-14T00:00:00.000Z',
        message: 'Approve?',
        pauseId: 'p1',
      },
    },
  });
  const degraded = ['bad-a', 'bad-b'].map(runId => ({
    type: 'degraded' as const,
    reason: 'run_unreadable' as const,
    runId,
  }));
  mockListAttentionQueueRows.mockImplementation(async () => [degraded[0]!, run, degraded[1]!]);
  mockListCodebaseClaims.mockImplementation(async () => [
    { id: 'other-id', name: 'other', default_cwd: '/r/other', storage_key: null },
  ]);
  try {
    const { app } = makeApp();
    for (const project of ['', '&project=other']) {
      const warnings = project ? degraded.map(({ type, reason }) => ({ type, reason })) : degraded;
      const list = await app.request(`/api/runs/attention?all=false${project}`);
      expect(list.status).toBe(200);
      const body = runsNeedingAttentionResponseSchema.parse(await list.json());
      expect(body.degraded).toEqual(warnings);
      expect(body.runs.map(run => run.id)).toEqual(project ? [] : [run.id]);
      expect(body.items.map(item => heldRunOf(item)?.id)).toEqual(project ? [] : [run.id]);
      for (const countBy of ['', '&countBy=project']) {
        const response = await app.request(
          `/api/runs/attention?label=missing%3Dyes${project}${countBy}`
        );
        expect(response.status).toBe(200);
        expect(await response.json()).toEqual(
          countBy
            ? { counts: { by: 'project', counts: [] }, degraded: warnings }
            : { runs: [], items: [], answerRefusals: {}, lines: {}, degraded: warnings }
        );
      }
    }
  } finally {
    mockListAttentionQueueRows.mockReset();
  }
});

describe('reading an item over HTTP', () => {
  // An item is only ever in a registered project, so the reads name one by its project key.
  const widgets = {
    id: 'widgets-id',
    name: 'acme/widgets',
    kind: 'repo',
    default_cwd: '/r/w',
    storage_key: null,
  };
  const item = { id: 'item-row', projectKey: 'acme/widgets', key: 'issues/7' };
  beforeEach(() => {
    mockListCodebaseClaims.mockImplementation(async () => [widgets]);
  });
  afterEach(() => {
    mockListCodebaseClaims.mockImplementation(async () => [
      { name: 'project', default_cwd: '/tmp/project', storage_key: null },
    ]);
  });
  const asking: WorkflowRun = {
    ...MOCK_RUNNING_RUN,
    id: 'run-item',
    status: 'paused',
    item_id: item.id,
    metadata: {
      wait: {
        owner: 'node',
        nodeId: 'ask',
        kind: 'attention',
        waitingSince: '2026-10-14T00:00:00.000Z',
        message: 'Accept the scope?',
        pauseId: 'pause-1',
      },
    },
  };

  test('reads a known item by project and key, with its question and answers', async () => {
    // The read resolves the item twice: once for its queued starts, then for its runs.
    mockGetItemRuns.mockImplementation(async (projectKey, key) =>
      projectKey === item.projectKey && key === item.key
        ? { item, runs: [asking], descendantIds: [] }
        : null
    );
    mockListAttentionQueueRows.mockImplementationOnce(async () => [
      makeDashboardWorkflowRun(asking),
    ]);
    mockListEventsForRuns.mockImplementationOnce(
      async runIds =>
        new Map(
          runIds.map(id => [
            id,
            [
              {
                id: 'event-1',
                workflow_run_id: id,
                event_type: 'approval_received',
                step_index: null,
                step_name: 'review',
                data: { via: 'api', decision: 'approved', comment: 'ok' },
                created_at: '2026-10-13T00:00:00.000Z',
              },
            ],
          ])
        )
    );
    try {
      const { app } = makeApp();
      const response = await app.request(
        `/api/items?project=${encodeURIComponent(item.projectKey)}&key=${encodeURIComponent(item.key)}`
      );
      expect(response.status).toBe(200);
      const read = itemReadSchema.parse(await response.json());
      expect(read.item).toEqual(item);
      expect(read.runs.map(run => [run.id, run.status])).toEqual([['run-item', 'paused']]);
      expect(read.questions.map(question => heldRunOf(question)?.id)).toEqual(['run-item']);
      expect(read.answers).toMatchObject([
        { kind: 'gate', runId: 'run-item', decision: 'approved' },
      ]);
      expect(read.queued).toEqual([]);
    } finally {
      mockGetItemRuns.mockImplementation(async () => null);
    }
  });

  test("a completed run's recorded change size reaches the console's item read", async () => {
    const changeSize = {
      base: 'a'.repeat(40),
      commit: 'b'.repeat(40),
      files: 2,
      added: 120,
      removed: 1,
    };
    const built: WorkflowRun = {
      ...MOCK_RUNNING_RUN,
      id: 'run-built',
      status: 'completed',
      item_id: item.id,
      completed_at: new Date('2026-10-14T00:00:00.000Z'),
      metadata: { change_size: changeSize },
    };
    mockGetItemRuns.mockImplementation(async () => ({ item, runs: [built], descendantIds: [] }));
    mockListAttentionQueueRows.mockImplementationOnce(async () => []);
    try {
      const response = await makeApp().app.request(
        `/api/items?project=${encodeURIComponent(item.projectKey)}&key=${encodeURIComponent(item.key)}`
      );
      expect(response.status).toBe(200);
      const read = itemReadSchema.parse(await response.json());
      expect(read.runs.map(run => run.changeSize)).toEqual([changeSize]);
    } finally {
      mockGetItemRuns.mockImplementation(async () => null);
    }
  });

  test('an unknown key is 404 and a missing parameter is 400', async () => {
    const { app } = makeApp();
    const unknown = await app.request(
      `/api/items?project=${encodeURIComponent(item.projectKey)}&key=nope`
    );
    expect(unknown.status).toBe(404);
    expect((await app.request('/api/items?key=nope')).status).toBe(400);
  });

  test('a project nothing matches is refused as the item operations refuse it: 404 unknown_project, 400 project_ambiguous', async () => {
    const { app } = makeApp();
    for (const path of [
      '/api/items?project=acem/web&key=x',
      '/api/items/window?project=acem/web',
    ]) {
      const response = await app.request(path);
      expect(response.status).toBe(404);
      const refusal = unknownProjectRefusal('acem/web');
      expect(await response.json()).toEqual({ error: refusal.message, refusal });
    }

    mockListCodebaseClaims.mockImplementationOnce(async () => [
      widgets,
      { ...widgets, id: 'twin-id' },
    ]);
    const ambiguous = await app.request(
      `/api/items/window?project=${encodeURIComponent(widgets.name)}`
    );
    expect(ambiguous.status).toBe(400);
    expect(await ambiguous.json()).toMatchObject({
      refusal: {
        code: 'project_ambiguous',
        candidates: [
          { id: 'widgets-id', name: widgets.name },
          { id: 'twin-id', name: widgets.name },
        ],
      },
    });
  });

  test('a window read answers a page or, with all=true, the whole window; a bad cursor or all beside a limit is 400', async () => {
    const { app } = makeApp();
    const window = `/api/items/window?project=${encodeURIComponent(item.projectKey)}&since=7d`;
    for (const query of ['', '&states=waiting,running&all=true']) {
      mockListItemsInWindow.mockImplementationOnce(async () => [item]);
      mockListAttentionQueueRows.mockImplementationOnce(async () => []);
      mockGetItemRuns.mockImplementationOnce(async () => ({
        item,
        runs: [asking],
        descendantIds: [],
      }));
      const response = await app.request(`${window}${query}`);
      expect(response.status).toBe(200);
      const page = itemWindowSchema.parse(await response.json());
      expect(page.items.map(read => [read.item.key, read.runs.map(run => run.id)])).toEqual([
        [item.key, ['run-item']],
      ]);
      expect(page.next).toBeNull();
    }
    expect((await app.request(`${window}&after=nope`)).status).toBe(400);
    expect((await app.request(`${window}&all=true&limit=5`)).status).toBe(400);
  });

  test('a database failure while resolving the project is an opaque 500, not a refusal', async () => {
    mockListCodebaseClaims.mockImplementationOnce(async () => {
      throw new Error('connection refused at 10.0.0.5:5432');
    });
    const { app } = makeApp();
    const response = await app.request(
      `/api/items?project=${encodeURIComponent(item.projectKey)}&key=${encodeURIComponent(item.key)}`
    );
    expect(response.status).toBe(500);
    expect(JSON.stringify(await response.json())).not.toContain('10.0.0.5');
  });
});

// The attention list reads the runs that stopped their item from the store; these tests name them.
const realItemStops = { ...(await import('@archon/core/db/item-stops')) };
const mockListStoppedItemRuns = mock<
  typeof import('@archon/core/db/item-stops')['listStoppedItemRuns']
>(async () => []);
const mockListRunFailures = mock<typeof import('@archon/core/db/item-stops')['listRunFailures']>(
  async () => []
);
mock.module('@archon/core/db/item-stops', () => ({
  ...realItemStops,
  listStoppedItemRuns: mockListStoppedItemRuns,
  listRunFailures: mockListRunFailures,
}));

describe('stopped items over HTTP', () => {
  const ended = new Date('2026-12-01T10:00:00.000Z');
  const onItem = (id: string, workflow: string, run: Partial<WorkflowRun>): WorkflowRun => ({
    ...MOCK_RUNNING_RUN,
    id,
    workflow_name: workflow,
    item_id: `item-${id}`,
    completed_at: ended,
    ...run,
  });
  // The three stops #6666 saw: a failed stage, a waiting stage whose follow-up start was
  // refused before launch, and a waiting stage nothing followed.
  const failed = onItem('run-failed', 'stage-build', {
    status: 'failed',
    metadata: { error: 'provider stream ended before settled' },
  });
  const refused = onItem('run-refused', 'link', {
    status: 'completed',
    completed_outcome: 'waiting',
    metadata: {
      item_stopped: {
        summary: null,
        refused: [
          {
            receiptId: 'receipt-1',
            bindingId: 'attend-on-link',
            workflow: 'attend',
            reason: 'launch_preparation_failed',
            refusedAt: ended.toISOString(),
          },
        ],
      },
    },
  });
  const unfollowed = onItem('run-unfollowed', 'split', {
    status: 'completed',
    completed_outcome: 'waiting',
    metadata: { item_stopped: { summary: null } },
  });

  test('lists a failed observing run and a timer that failed, with the lines the console draws them from', async () => {
    const observing = onItem('run-observing', 'inspect', {
      status: 'failed',
      metadata: { error: 'refused', observes_item: true, run_failed: true },
    });
    const nightly = onItem('run-nightly', 'nightly', {
      status: 'failed',
      item_id: null,
      metadata: { error: 'refused', run_failed: true },
    });
    const timer = {
      sourceInstanceId: 'reports',
      bindingId: 'nightly',
      count: 3,
      firstFailedAt: '2026-11-29T10:00:00.000Z',
    };
    mockListRunFailures.mockImplementation(async () => [
      { run: observing },
      { run: nightly, timer },
    ]);
    mockListAttentionQueueRows.mockImplementation(async () => []);
    try {
      const response = await makeApp().app.request('/api/runs/attention');
      const { items, lines } = runsNeedingAttentionResponseSchema.parse(await response.json());
      expect(items).toMatchObject([
        {
          kind: 'run_failed',
          failedIn: { runId: 'run-observing' },
          failed: { error: 'refused' },
        },
        {
          kind: 'run_failed',
          ref: 'run-failed:timer:reports:nightly',
          failedIn: { runId: 'run-nightly' },
          timer: { ...timer, lastFailedAt: ended.toISOString() },
        },
      ]);
      expect(lines['run-failed:run-observing']).toContain('inspect failed: refused');
      expect(lines['run-failed:timer:reports:nightly']).toContain(
        'nightly failed 3 times since 2026-11-29T10:00:00.000Z, last: refused'
      );
    } finally {
      mockListRunFailures.mockImplementation(async () => []);
      mockListAttentionQueueRows.mockReset();
    }
  });

  test('lists each stop with the lines the CLI prints for it, its next step included', async () => {
    mockListStoppedItemRuns.mockImplementation(async () => [failed, refused, unfollowed]);
    mockGetItem.mockImplementation(async id => ({
      id,
      projectKey: '_cwd/scratch',
      key: id.replace('item-', 'issues/'),
    }));
    mockListAttentionQueueRows.mockImplementation(async () => []);
    try {
      const response = await makeApp().app.request('/api/runs/attention');
      expect(response.status).toBe(200);
      const { items, lines } = runsNeedingAttentionResponseSchema.parse(await response.json());
      expect(items.map(item => item.ref).sort()).toEqual([
        'stopped:run-failed',
        'stopped:run-refused',
        'stopped:run-unfollowed',
      ]);
      for (const item of items) {
        if (isHeldByRun(item)) throw new Error(`${item.ref} is held by a run`);
        expect(lines[item.ref]).toEqual(attentionItemWithoutRunLines(item));
      }
      expect(lines['stopped:run-failed']).toContainEqual(
        expect.stringContaining('archon workflow restart --run run-failed')
      );
      expect(lines['stopped:run-refused']).toContainEqual(
        expect.stringContaining('archon start retry --start receipt-1')
      );
      expect(lines['stopped:run-refused']).toContainEqual(
        expect.stringContaining('archon start inspect receipt-1')
      );
    } finally {
      mockListStoppedItemRuns.mockImplementation(async () => []);
      mockGetItem.mockImplementation(async () => null);
      mockListAttentionQueueRows.mockReset();
    }
  });
});

describe('asks answered and withdrawn by ref over HTTP', () => {
  const left: WorkflowRun = { ...MOCK_RUNNING_RUN, status: 'completed' };
  const open: StoredItemAsk = {
    id: 'a1',
    itemId: 'item-1',
    runId: left.id,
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
    openedAt: '2026-11-16T10:00:00.000Z',
    closed: null,
  };
  const answered: StoredItemAsk = {
    ...open,
    closed: {
      as: 'answered',
      answer: { decision: 'keep', text: '' },
      act: { at: '2026-11-16T11:00:00.000Z', via: 'api', by: null, byProof: null, fromRun: null },
    },
  };
  const post = (path: string, body: object) =>
    makeApp().app.request(path, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
  const withAsk = (ask: StoredItemAsk | null): void => {
    mockGetItemAsk.mockImplementation(async () => ask);
    mockGetWorkflowRun.mockImplementation(async () => left);
  };

  test('the attention list carries a stored open ask with its item and no run, and its CLI text', async () => {
    const item = { id: 'item-1', projectKey: 'acme/widgets', key: 'issues/7' };
    withAsk(open);
    mockListOpenItemAsks.mockImplementation(async () => [open]);
    mockGetItem.mockImplementation(async () => item);
    mockListAttentionQueueRows.mockImplementation(async () => []);
    try {
      const response = await makeApp().app.request('/api/runs/attention');
      expect(response.status).toBe(200);
      const { items, lines } = runsNeedingAttentionResponseSchema.parse(await response.json());
      expect(items).toHaveLength(1);
      const [ask] = items;
      if (ask === undefined || isHeldByRun(ask)) throw new Error('expected an ask no run holds');
      // The lines `archon workflow attention` prints under the item's heading.
      expect(lines).toEqual({ 'ask:a1': attentionItemWithoutRunLines(ask) });
      expect(lines['ask:a1']).toContain('withdraw: archon workflow withdraw --ref ask:a1');
      expect(items[0]).toMatchObject({
        ref: 'ask:a1',
        item,
        message: 'Keep the flag?',
        context: 'Two readings.',
        askedIn: { runId: left.id, workflow: 'plan' },
      });
      expect(items[0]).not.toHaveProperty('run');
    } finally {
      mockListOpenItemAsks.mockImplementation(async () => []);
      mockGetItem.mockImplementation(async () => null);
      mockListAttentionQueueRows.mockReset();
    }
  });

  test('the list says which asks the caller may not answer, and why', async () => {
    withAsk(open);
    mockListOpenItemAsks.mockImplementation(async () => [open]);
    mockListAttentionQueueRows.mockImplementation(async () => []);
    const refusals = async (): Promise<Record<string, string>> => {
      const response = await makeApp().app.request('/api/runs/attention');
      expect(response.status).toBe(200);
      return runsNeedingAttentionResponseSchema.parse(await response.json()).answerRefusals;
    };
    try {
      expect(await refusals()).toEqual({});
      setSessionUserId('member');
      expect((await refusals())['ask:a1']).toContain('admin can answer it.');
    } finally {
      setSessionUserId(undefined);
      mockListOpenItemAsks.mockImplementation(async () => []);
      mockListAttentionQueueRows.mockReset();
    }
  });

  test('the attention list returns 503 and logs the original role lookup failure', async () => {
    const cause = new Error('synthetic role lookup failed');
    withAsk(open);
    mockListOpenItemAsks.mockImplementation(async () => [open]);
    mockListAttentionQueueRows.mockImplementation(async () => []);
    mockGetUserById.mockRejectedValueOnce(cause);
    setSessionUserId('member');
    try {
      const response = await makeApp().app.request('/api/runs/attention');
      expect(response.status).toBe(503);
      expect(await response.text()).not.toContain(cause.message);
      expect(mockLogger.error).toHaveBeenCalledWith(
        { err: cause },
        'list_runs_needing_attention_failed'
      );
    } finally {
      setSessionUserId(undefined);
      mockListOpenItemAsks.mockImplementation(async () => []);
      mockListAttentionQueueRows.mockReset();
    }
  });

  test('an answer that settles the set says so, and that nothing was started when no binding matched', async () => {
    withAsk(open);
    mockAnswerItemAsk.mockImplementationOnce(async () => ({
      kind: 'closed',
      ask: answered,
      settled: true,
      startReceipts: [],
    }));
    const response = await post('/api/attention/answer', { ref: 'ask:a1', recommended: true });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      ref: 'ask:a1',
      answered: 'ask',
      action: 'answer',
      unchanged: false,
      item: expect.objectContaining({ ref: 'ask:a1', message: 'Keep the flag?' }),
      settled: true,
      nothingStarted: true,
      starts: [],
    });
    expect(mockAnswerItemAsk.mock.calls.at(-1)?.[0]).toMatchObject({
      askId: 'a1',
      answer: { decision: 'keep', text: '' },
      via: 'api',
    });
  });

  test('a repeat is unchanged, a different answer is 409, an undeclared option is 400', async () => {
    withAsk(answered);
    mockAnswerItemAsk.mockImplementationOnce(async () => ({ kind: 'unchanged', ask: answered }));
    const repeat = await post('/api/attention/answer', { ref: 'ask:a1', choose: ['keep'] });
    expect(repeat.status).toBe(200);
    expect(await repeat.json()).toMatchObject({ unchanged: true });

    mockAnswerItemAsk.mockImplementationOnce(async () => ({ kind: 'refused', ask: answered }));
    const differently = await post('/api/attention/answer', { ref: 'ask:a1', choose: ['drop'] });
    expect(differently.status).toBe(409);
    expect(await differently.json()).toMatchObject({ refusal: { code: 'already_answered' } });

    const calls = mockAnswerItemAsk.mock.calls.length;
    const undeclared = await post('/api/attention/answer', { ref: 'ask:a1', choose: ['nope'] });
    expect(undeclared.status).toBe(400);
    expect(await undeclared.json()).toMatchObject({ refusal: { code: 'answer_invalid' } });
    expect(mockAnswerItemAsk.mock.calls.length).toBe(calls);
  });

  test('a signed-in member who did not start the run is refused an answer, and nothing is recorded', async () => {
    withAsk(open);
    const calls = mockAnswerItemAsk.mock.calls.length;
    setSessionUserId('member');
    try {
      const refused = await post('/api/attention/answer', { ref: 'ask:a1', choose: ['keep'] });
      expect(refused.status).toBe(403);
      expect(await refused.json()).toMatchObject({ refusal: { code: 'not_permitted' } });
    } finally {
      setSessionUserId(undefined);
    }
    expect(mockAnswerItemAsk.mock.calls.length).toBe(calls);
  });

  // A paused gate's 409 `not_withdrawable` is the conformance suite's, over a real store.
  test('a withdrawal is 200, and an unknown ref is 404', async () => {
    withAsk(open);
    mockWithdrawItemAsk.mockImplementationOnce(async () => ({
      kind: 'closed',
      ask: {
        ...open,
        closed: {
          as: 'withdrawn',
          act: {
            at: '2026-11-16T11:00:00.000Z',
            via: 'api',
            by: null,
            byProof: null,
            fromRun: null,
          },
        },
      },
      settled: false,
      startReceipts: [],
    }));
    const withdrawn = await post('/api/attention/withdraw', { ref: 'ask:a1' });
    expect(withdrawn.status).toBe(200);
    expect(await withdrawn.json()).toEqual({
      ref: 'ask:a1',
      action: 'withdraw',
      unchanged: false,
      item: expect.objectContaining({ ref: 'ask:a1' }),
      settled: false,
      starts: [],
    });

    withAsk(null);
    const missing = await post('/api/attention/withdraw', { ref: 'ask:missing' });
    expect(missing.status).toBe(404);
    expect(await missing.json()).toMatchObject({ refusal: { code: 'unknown_ref' } });
  });
});

describe("answers to a paused run's attention wait by ref over HTTP", () => {
  const pausedAt = (fields: Partial<WorkflowAttentionWaitContext>): WorkflowRun => ({
    ...MOCK_RUNNING_RUN,
    // A ref names its run by UUID, as every store mints one.
    id: '0a63be1c-4c53-44d3-9126-e6db59d126fd',
    status: 'paused',
    metadata: {
      wait: {
        owner: 'node',
        nodeId: 'ask',
        kind: 'attention',
        waitingSince: '2026-11-16T10:00:00.000Z',
        message: 'Merge it?',
        pauseId: 'pause-1',
        form: 'select',
        options: [{ id: 'merge' }],
        ...fields,
      },
    },
  });
  const answer = async (run: WorkflowRun, body: object) => {
    mockGetWorkflowRun.mockImplementation(async id => (id === run.id ? run : null));
    const response = await makeApp().app.request('/api/attention/answer', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ref: `${run.id}:pause-1`, ...body }),
    });
    return { status: response.status, body: await response.text() };
  };

  test('an answer the wait does not declare is 400 and is not recorded', async () => {
    const calls = mockAnswerAttentionWait.mock.calls.length;
    try {
      const undeclared = await answer(pausedAt({}), { choose: ['nope'] });
      expect(undeclared.status).toBe(400);
      expect(undeclared.body).toContain('nope');
      expect(mockAnswerAttentionWait.mock.calls.length).toBe(calls);
    } finally {
      mockGetWorkflowRun.mockReset();
    }
  });

  test("a store failure while recording a valid answer is the server's 500", async () => {
    mockAnswerAttentionWait.mockImplementationOnce(async () => {
      throw new Error('db down');
    });
    try {
      const failed = await answer(pausedAt({}), { choose: ['merge'] });
      expect(failed.status).toBe(500);
      expect(failed.body).not.toContain('db down');
    } finally {
      mockGetWorkflowRun.mockReset();
    }
  });
});

// The attention list reads refused starts from the store; this test names one.
const realRefusedStarts = { ...(await import('@archon/core/db/refused-starts')) };
const mockListStoredRefusedStarts = mock<
  typeof import('@archon/core/db/refused-starts')['listStoredRefusedStarts']
>(async () => []);
mock.module('@archon/core/db/refused-starts', () => ({
  ...realRefusedStarts,
  listStoredRefusedStarts: mockListStoredRefusedStarts,
}));

test('a linked refused start keeps the run that caused it in the body and its lines', async () => {
  mockListStoredRefusedStarts.mockImplementation(async () => [
    {
      startId: null,
      codebaseId: null,
      receiptId: 'receipt-7',
      bindingId: 'judge-order',
      hostId: 'host',
      workflow: 'stage-ai',
      cwd: null,
      itemKey: 'order-1',
      refusal: { reason: 'no_default_provider' },
      refusedAt: '2026-12-01T10:00:00.000Z',
      messages: null,
      causedBy: { runId: 'run-member', workflow: 'stage-a' },
      causeCodebaseId: null,
      restartOf: null,
      timer: false,
      standsAlone: false,
      withdrawable: false,
      retryable: true,
    },
  ]);
  mockListAttentionQueueRows.mockImplementation(async () => []);
  try {
    const response = await makeApp().app.request('/api/runs/attention');
    expect(response.status).toBe(200);
    const { items, lines } = runsNeedingAttentionResponseSchema.parse(await response.json());
    const [refused] = items;
    if (refused?.kind !== 'refused_start') throw new Error('Expected the refused start');
    expect(refused.start.causedBy).toEqual({ runId: 'run-member', workflow: 'stage-a' });
    // The code stays the contract; its words come with it, so no reader needs the code list.
    expect(refused.start.reason).toBe('no_default_provider');
    expect(refused.start.reasonText).toBe('no default AI provider is set');
    expect(lines[refused.ref]).toContainEqual(
      expect.stringContaining('caused by the end of run run-member (stage-a)')
    );
  } finally {
    mockListStoredRefusedStarts.mockImplementation(async () => []);
    mockListAttentionQueueRows.mockReset();
  }
});

test("a refused start's reasonText names the file setting it could not use, not only the code", async () => {
  mockListStoredRefusedStarts.mockImplementation(async () => [
    {
      startId: null,
      codebaseId: null,
      receiptId: 'receipt-8',
      bindingId: 'review-on-plan',
      hostId: 'host',
      workflow: 'review',
      cwd: null,
      itemKey: 'order-2',
      refusal: {
        reason: 'file_setting_missing',
        fileSetting: { setting: 'rubric', path: '/x/rubric.md', origin: 'project' },
      },
      refusedAt: '2026-12-01T10:00:00.000Z',
      messages: null,
      causedBy: null,
      causeCodebaseId: null,
      restartOf: null,
      timer: false,
      standsAlone: false,
      withdrawable: false,
      retryable: true,
    },
  ]);
  mockListAttentionQueueRows.mockImplementation(async () => []);
  try {
    const response = await makeApp().app.request('/api/runs/attention');
    const { items } = runsNeedingAttentionResponseSchema.parse(await response.json());
    const [refused] = items;
    if (refused?.kind !== 'refused_start') throw new Error('Expected the refused start');
    expect(refused.start.reasonText).toBe(
      "pack file setting 'rubric' names /x/rubric.md, which does not exist or is not a file (value from the project's pack settings file)"
    );
  } finally {
    mockListStoredRefusedStarts.mockImplementation(async () => []);
    mockListAttentionQueueRows.mockReset();
  }
});

describe('malformed JSON body', () => {
  // makeApp composes the app with registerServerRoutes, as the server does. The
  // body carries a bare word, which the JSON parser quotes in its error, so a
  // test can see that no log call holds it.
  const marker = 'bodymarker7439';
  const body = `{"ref":${marker}`;
  const loggedText = (): string =>
    JSON.stringify(
      (['fatal', 'error', 'warn', 'info', 'debug', 'trace'] as const).flatMap(
        level => mockLogger[level].mock.calls
      ),
      // An Error's message and stack are not enumerable; the real log serializer keeps them.
      (_key, value: unknown) =>
        value instanceof Error ? { message: value.message, stack: value.stack } : value
    );
  const send = (path: string): Promise<Response> =>
    Promise.resolve(
      makeApp().app.request(path, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body,
      })
    );

  test.each(['/api/conversations'])(
    'POST %s answers 400 saying the JSON did not parse, and logs no body',
    async path => {
      const response = await send(path);
      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({ error: 'Malformed JSON in request body' });
      expect(loggedText()).not.toContain(marker);
    }
  );

  test('a route that reads its own JSON body logs no body either', async () => {
    const response = await send('/api/conversations/conv-1/message');
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: 'Invalid JSON in request body' });
    expect(loggedText()).not.toContain(marker);
  });
});

test('the server composes the origin check in front of its routes and the login mount', async () => {
  const { app } = makeApp();
  for (const path of ['/api/runs/attention', '/api/auth/status', '/console']) {
    const response = await app.request(path, { headers: { origin: 'https://evil.example' } });
    expect(response.status, path).toBe(403);
  }
});
