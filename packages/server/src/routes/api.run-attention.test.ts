import {
  mockGetWorkflowRun,
  mockObserveRunOwner,
  mockListAttentionQueueRows,
  mockListWorkflowEvents,
  mockGetConversationById,
  mockFindLatestEnvironment,
  mockLabelAttentionWait,
  mockGetItemRuns,
  mockListItemsInWindow,
  mockListEventsForRuns,
  mockListCodebases,
  mockRecordItemRuling,
  mockWithdrawItemRuling,
  mockRecordItemEnd,
  mockGetItemAsk,
  mockGetItem,
  mockListOpenItemAsks,
  mockAnswerItemAsk,
  mockAnswerAttentionWait,
  mockWithdrawItemAsk,
  mockGetUserById,
  makeUser,
  setSessionUserId,
  MOCK_RUNNING_RUN,
  makeDashboardWorkflowRun,
  makeApp,
  mockLogger,
  TEST_WORKTREE,
} from '../test/api-workflow-runs-harness';
import { describe, test, expect, mock, spyOn } from 'bun:test';
import * as unfinishedRuns from '@archon/core/db/unfinished-runs';
import { heldRunOf, isHeldByRun } from '@archon/workflows/attention-queue';
import { attentionItemWithoutRunLines } from '@archon/workflows/attention-text';
import { itemReadSchema } from '@archon/workflows/item-read';
import { itemWindowSchema } from '@archon/workflows/item-window';
import { ItemEndRefusedError, itemEndSchema } from '@archon/workflows/schemas/item-end';
import type { StoredItemAsk } from '@archon/workflows/schemas/item-ask';
import {
  ItemRulingNotFoundError,
  ItemRulingOutsideProjectError,
  ItemRulingWithdrawnError,
  itemRulingSchema,
  type ItemRuling,
} from '@archon/workflows/schemas/item-ruling';
import type {
  WorkflowAttentionWaitContext,
  WorkflowRun,
} from '@archon/workflows/schemas/workflow-run';
import {
  workflowRunSchema as apiWorkflowRunSchema,
  runsNeedingAttentionResponseSchema,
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
    occurrence: 'legacy:hold',
    ref: `${run.id}:legacy:hold`,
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
      'archon workflow end-turn run-stalled'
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
        approval: { nodeId: 'parts', message: '', type: 'fan_out', childRunIds: ['run-child'] },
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
        kind: 'attention',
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
      expect((await app.request('/api/runs/attention?project=nowhere')).status).toBe(400);
    } finally {
      mockListAttentionQueueRows.mockReset();
      mockFindLatestEnvironment.mockReset();
    }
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
        expect(item.kind).toBe('attention');
        // Each child reads by its own ref, the one read of a single item.
        const read = await app.request(`/api/attention/item?ref=${encodeURIComponent(item.ref)}`);
        expect(read.status).toBe(200);
        expect(await read.json()).toEqual({ item });
      }
    } finally {
      mockListAttentionQueueRows.mockReset();
      mockGetWorkflowRun.mockImplementation(async () => null);
    }
  });

  test('refuses a stale label write with 409', async () => {
    mockGetWorkflowRun.mockImplementation(async id => (id === other.id ? other : null));
    try {
      const { app } = makeApp();

      const label = (body: unknown): Promise<Response> =>
        Promise.resolve(
          app.request(`/api/runs/${other.id}/attention/labels`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(body),
          })
        );
      const stale = await label({ occurrence: 'pause-old', set: { class: 'ci-other' } });
      expect(stale.status).toBe(409);
      expect(mockLabelAttentionWait).not.toHaveBeenCalled();

      mockLabelAttentionWait.mockImplementationOnce(async () => ({
        labeled: true,
        wait: { ...waitFor(other.id, { ci: 'other', class: 'ci-other' }), revision: 2 },
      }));
      const written = await label({ occurrence: `pause-${other.id}`, set: { class: 'ci-other' } });
      expect(written.status).toBe(200);
      expect(await written.json()).toEqual({
        runId: other.id,
        occurrence: `pause-${other.id}`,
        revision: 2,
        labels: { ci: 'other', class: 'ci-other' },
      });
      expect(mockLabelAttentionWait).toHaveBeenCalledWith(other.id, {
        pauseId: `pause-${other.id}`,
        set: { class: 'ci-other' },
        unset: [],
        via: 'api',
      });
    } finally {
      mockGetWorkflowRun.mockImplementation(async () => null);
      mockLabelAttentionWait.mockReset();
    }
  });

  test('a member who did not start the run is refused a label write, and nothing is written', async () => {
    const started = { ...other, user_id: 'starter-a' };
    mockGetWorkflowRun.mockImplementation(async id => (id === started.id ? started : null));
    setSessionUserId('member-b');
    try {
      const { app } = makeApp();
      const response = await app.request(`/api/runs/${started.id}/attention/labels`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ occurrence: `pause-${started.id}`, set: { class: 'ci-other' } }),
      });
      expect(response.status).toBe(403);
      expect(await response.text()).toContain('Only the user who started this run or an admin');
      expect(mockLabelAttentionWait).not.toHaveBeenCalled();
    } finally {
      setSessionUserId(undefined);
      mockGetWorkflowRun.mockImplementation(async () => null);
    }
  });
});

test('batch list and counts preserve degraded reports even when scope or labels exclude readable items', async () => {
  const run = makeDashboardWorkflowRun({
    ...MOCK_RUNNING_RUN,
    id: 'valid-gate',
    status: 'paused',
    metadata: { approval: { nodeId: 'review', message: 'Approve?' } },
  });
  const degraded = ['bad-a', 'bad-b'].map(runId => ({
    type: 'degraded' as const,
    reason: 'run_unreadable' as const,
    runId,
  }));
  mockListAttentionQueueRows.mockImplementation(async () => [degraded[0]!, run, degraded[1]!]);
  try {
    const { app } = makeApp();
    for (const project of ['', '&project=_cwd/unknown']) {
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
  const item = { id: 'item-row', projectKey: '_cwd/scratch', key: 'issues/7' };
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
    expect((await app.request('/api/items/window?project=no-such')).status).toBe(400);
  });

  test('a database failure while resolving the project is an opaque 500, not a 400', async () => {
    mockListCodebases.mockImplementationOnce(async () => {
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

describe('rulings on an item over HTTP', () => {
  const project = '_cwd/scratch';
  const ruling = (fields: Partial<ItemRuling> = {}): ItemRuling => ({
    kind: 'ruling',
    id: 'ruling-1',
    text: 'leave the chat readers for a follow-up',
    at: '2026-11-15T10:00:00.000Z',
    via: 'api',
    by: null,
    fromRun: null,
    withdrawn: null,
    ...fields,
  });
  const post = (path: string, body: unknown) =>
    makeApp().app.request(path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });

  test('the operator records a ruling with no question asked, under the name it declares', async () => {
    mockRecordItemRuling.mockImplementationOnce(async input =>
      ruling({ via: input.via, by: input.by })
    );
    const response = await post('/api/items/rulings', {
      project,
      key: 'issues/7',
      text: 'leave the chat readers for a follow-up',
      as: 'triage-agent',
    });
    expect(response.status).toBe(201);
    expect(itemRulingSchema.parse(await response.json())).toMatchObject({
      via: 'api',
      by: { declared: 'triage-agent' },
    });
    expect(mockRecordItemRuling.mock.calls.at(-1)?.[0]).toMatchObject({
      projectKey: project,
      key: 'issues/7',
      text: 'leave the chat readers for a follow-up',
    });
  });

  test('a user who is not an admin is refused; an admin is recorded as the user', async () => {
    setSessionUserId('member');
    try {
      const refused = await post('/api/items/rulings', { project, key: 'issues/7', text: 'no' });
      expect(refused.status).toBe(403);
      mockGetUserById.mockImplementationOnce(async id => ({ ...makeUser(id), role: 'admin' }));
      mockRecordItemRuling.mockImplementationOnce(async input => ruling({ by: input.by }));
      const recorded = await post('/api/items/rulings', {
        project,
        key: 'issues/7',
        text: 'yes',
        as: 'ignored',
      });
      expect(recorded.status).toBe(201);
      expect(itemRulingSchema.parse(await recorded.json()).by).toEqual({
        userId: 'user-from-member',
      });
    } finally {
      setSessionUserId(undefined);
    }
  });

  test('blank text is 400, and an unknown project is 400', async () => {
    expect((await post('/api/items/rulings', { project, key: 'k', text: '  ' })).status).toBe(400);
    mockListCodebases.mockImplementationOnce(async () => []);
    expect(
      (await post('/api/items/rulings', { project: 'no-such', key: 'k', text: 'x' })).status
    ).toBe(400);
  });

  test('withdrawing answers the withdrawn ruling, 404 for no such ruling, 409 when already withdrawn', async () => {
    const withdrawn = ruling({
      withdrawn: { at: '2026-11-15T11:00:00.000Z', via: 'api', by: null, fromRun: null },
    });
    mockWithdrawItemRuling.mockImplementationOnce(async () => withdrawn);
    const response = await post('/api/items/rulings/ruling-1/withdraw', {});
    expect(response.status).toBe(200);
    expect(itemRulingSchema.parse(await response.json())).toEqual(withdrawn);
    expect(mockWithdrawItemRuling.mock.calls.at(-1)?.[0]).toMatchObject({
      rulingId: 'ruling-1',
      via: 'api',
    });
    mockWithdrawItemRuling.mockImplementationOnce(async () => {
      throw new ItemRulingNotFoundError('nope');
    });
    expect((await post('/api/items/rulings/nope/withdraw', {})).status).toBe(404);
    mockWithdrawItemRuling.mockImplementationOnce(async () => {
      throw new ItemRulingWithdrawnError('ruling-1');
    });
    expect((await post('/api/items/rulings/ruling-1/withdraw', {})).status).toBe(409);
  });

  test('a withdrawal that names a project passes it on, and a ruling outside it is 400', async () => {
    mockWithdrawItemRuling.mockImplementationOnce(async () => {
      throw new ItemRulingOutsideProjectError('ruling-1', 'scratch');
    });
    const refused = await post('/api/items/rulings/ruling-1/withdraw', { project });
    expect(refused.status).toBe(400);
    expect(((await refused.json()) as { error: string }).error).toContain('outside project');
    expect(mockWithdrawItemRuling.mock.calls.at(-1)?.[0]).toMatchObject({
      rulingId: 'ruling-1',
      projectKey: expect.any(String),
    });
    // Without a project the withdrawal is not scoped.
    mockWithdrawItemRuling.mockImplementationOnce(async () => ruling());
    await post('/api/items/rulings/ruling-1/withdraw', {});
    expect(mockWithdrawItemRuling.mock.calls.at(-1)?.[0]).not.toHaveProperty('projectKey');
  });
});

describe('ending an item over HTTP', () => {
  const item = { id: 'item-row', projectKey: '_cwd/scratch', key: 'issues/9' };
  const post = (body: unknown) =>
    makeApp().app.request('/api/items/ends', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
  const body = { project: item.projectKey, key: item.key, reason: 'Folded into issues/7.' };

  test('a refusal is 409 naming what is live; an end is 201', async () => {
    const failed: WorkflowRun = { ...MOCK_RUNNING_RUN, status: 'failed', item_id: item.id };
    mockGetItemRuns.mockImplementation(async () => ({ item, runs: [failed], descendantIds: [] }));
    try {
      const blocker = { kind: 'run', runId: 'run-live', status: 'running' } as const;
      mockRecordItemEnd.mockImplementationOnce(async () => {
        throw new ItemEndRefusedError(item.key, blocker);
      });
      const refused = await post({ ...body, as: 'triage-agent' });
      expect(refused.status).toBe(409);
      expect(await refused.json()).toMatchObject({ blocker });
      mockRecordItemEnd.mockImplementationOnce(async input => ({
        kind: 'ended',
        id: 'end-1',
        reason: input.reason,
        at: '2026-11-24T10:00:00.000Z',
        via: input.via,
        by: input.by,
        fromRun: null,
      }));
      const recorded = await post({ ...body, as: 'triage-agent' });
      expect(recorded.status).toBe(201);
      expect(itemEndSchema.parse(await recorded.json())).toMatchObject({
        via: 'api',
        by: { declared: 'triage-agent' },
        reason: 'Folded into issues/7.',
      });
      expect(mockRecordItemEnd.mock.calls.at(-1)?.[0]).toMatchObject({ itemId: item.id });
    } finally {
      mockGetItemRuns.mockImplementation(async () => null);
    }
  });

  test('an unknown key is 404, a blank reason or an operator naming nobody is 400', async () => {
    expect((await post({ ...body, as: 'triage-agent' })).status).toBe(404);
    expect((await post({ ...body, as: 'triage-agent', reason: ' ' })).status).toBe(400);
    const failed: WorkflowRun = { ...MOCK_RUNNING_RUN, status: 'failed', item_id: item.id };
    mockGetItemRuns.mockImplementation(async () => ({ item, runs: [failed], descendantIds: [] }));
    try {
      expect((await post(body)).status).toBe(400);
    } finally {
      mockGetItemRuns.mockImplementation(async () => null);
    }
  });

  test('a user who is not an admin is refused, and nothing is written', async () => {
    const calls = mockRecordItemEnd.mock.calls.length;
    setSessionUserId('member');
    try {
      expect((await post(body)).status).toBe(403);
    } finally {
      setSessionUserId(undefined);
    }
    expect(mockRecordItemEnd.mock.calls.length).toBe(calls);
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

  test('lists a failed observing run with the lines the console draws it from', async () => {
    const observing = onItem('run-observing', 'inspect', {
      status: 'failed',
      metadata: { error: 'refused', observes_item: true, run_failed: true },
    });
    mockListRunFailures.mockImplementation(async () => [observing]);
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
      ]);
      expect(lines['run-failed:run-observing']).toContain('inspect failed: refused');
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
        expect.stringContaining('archon workflow run --supersedes run-failed')
      );
      expect(lines['stopped:run-refused']).toContainEqual(
        expect.stringContaining('archon trigger retry --receipt receipt-1')
      );
      expect(lines['stopped:run-refused']).toContainEqual(
        expect.stringContaining('archon trigger inspect receipt-1')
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
      act: { at: '2026-11-16T11:00:00.000Z', via: 'api', by: null, fromRun: null },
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
      expect((await refusals())['ask:a1']).toContain('admin can respond to it.');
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
          act: { at: '2026-11-16T11:00:00.000Z', via: 'api', by: null, fromRun: null },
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
      receiptId: 'receipt-7',
      bindingId: 'judge-order',
      hostId: 'host',
      workflow: 'stage-ai',
      cwd: null,
      itemKey: 'order-1',
      refusal: { reason: 'no_default_provider' },
      refusedAt: '2026-12-01T10:00:00.000Z',
      causedBy: { runId: 'run-member', workflow: 'stage-a' },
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
      causedBy: null,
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

  test.each(['/api/runs/run-1/attention/labels', '/api/conversations'])(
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
