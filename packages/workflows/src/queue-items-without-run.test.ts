import { describe, expect, test } from 'bun:test';
import { mkdtempSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { trackTempRoots } from '@archon/paths/test-utils';
import { getArchonWorkspacesPath } from '@archon/paths/archon-paths';
import {
  askQueueItem,
  refusedStartItems,
  runFailedItems,
  stoppedQueueItem,
  unreadableStartItems,
  unreadTriggerFilesItems,
  type RunFailedItemStore,
} from './queue-items-without-run';
import { processesLeftItems } from './processes-left-item';
import { containerLeakedItems, type ContainerLeakedItemStore } from './container-leaked-item';
import { inQuery } from './attention-query';
import { attentionItemWithoutRunLines } from './attention-text';
import { projectRef } from './project-ref';
import { START_AGAIN_WITH } from './run-failed-text';
import { OPERATOR_START_BINDING_ID } from './schemas/resource-start';
import { itemStoppedMetadata } from './schemas/run-metadata';
import type { StoredItemAsk } from './schemas/item-ask';
import type { RefusedStart } from './resource-start-store';
import type { WorkflowRun } from './schemas/workflow-run';
import { ResumeCheckoutReleasedError } from './store';

describe('an ask as a queue item', () => {
  const store = {
    getItem: async () => null,
    getItemPriority: async () => null,
    getWorkflowRun: async () => null,
    getProjectIdentity: async () => null,
    getProjectByKey: async () => null,
  };
  test("carries each declared option's label, so Needs you shows the option's words", async () => {
    const stored: StoredItemAsk = {
      id: 'a1',
      itemId: 'item-1',
      runId: 'run-gone',
      workflowName: 'landgate',
      position: 0,
      ask: {
        question: 'Merge it?',
        context: 'Checks passed.',
        options: [
          { id: 'land', label: 'merge it', does: 'Merges it.', cost: 'None.' },
          { id: 'drop', does: 'Drops it.', cost: 'The work.' },
        ],
        recommendation: null,
        artifacts: [],
      },
      openedAt: '2026-06-03T10:00:00.000Z',
      closed: null,
    };
    const item = await askQueueItem(store, stored);
    expect(item.options.map(option => [option.id, option.label])).toEqual([
      ['land', 'merge it'],
      ['drop', undefined],
      ['other', 'Other'],
    ]);
    expect(item.other).toBe(true);
    expect(item).not.toHaveProperty('name');

    // An ask whose workflow closed `other` offers its own options only; a name is passed on.
    const closed = await askQueueItem(store, {
      ...stored,
      ask: { ...stored.ask, name: 'route', other: false },
    });
    expect(closed.options.map(option => option.id)).toEqual(['land', 'drop']);
    expect(closed).not.toHaveProperty('other');
    expect(closed).toMatchObject({ name: 'route', message: 'Merge it?' });
  });
});

describe('an unreadable queued start', () => {
  test("carries its host's failed drain, is listed in every project scope, and names the cause, the withdrawal and the drain after", async () => {
    const start = (requestId: string, hostId: string) => ({
      requestId,
      resource: 'pool',
      hostId,
      itemId: null,
      queuedAt: '2026-12-01T10:00:00.000Z',
      behind: 0,
    });
    const store = {
      listUnreadableQueuedStarts: async () => [start('q-1', 'h1'), start('q-2', 'h2')],
      getItem: async () => null,
      getItemPriority: async () => null,
      getProjectByKey: async () => null,
    };
    const cause = "Queued request 'q-1' is invalid; withdraw it: archon start withdraw --start q-1";
    const failedAt = '2026-12-01T11:00:00.000Z';
    const [carrying, plain] = await unreadableStartItems(store, [
      { hostId: 'h1', cause, failedAt },
    ]);
    if (!carrying || !plain) throw new Error('missing items');
    expect(carrying.drainFailed).toEqual({ cause, failedAt });
    expect(plain.drainFailed).toBeUndefined();
    const project = projectRef('acme/widgets', null);
    expect(inQuery(carrying, { scope: { kind: 'project', project }, labels: {} })).toBe(true);
    expect(attentionItemWithoutRunLines(carrying)).toEqual([
      'a start queued on pool (host h1) cannot be read; nothing is queued behind it yet',
      `the drain of host h1 has failed since ${failedAt}: ${cause}`,
      'withdraw it: archon start withdraw --start q-1, then drain it again: archon trigger drain --host h1',
    ]);
    expect(attentionItemWithoutRunLines(plain)).toEqual([
      'a start queued on pool (host h2) cannot be read; nothing is queued behind it yet',
      'withdraw it: archon start withdraw --start q-2',
    ]);
  });
});

describe('trigger files that do not read', () => {
  const file = {
    file: '/home/triggers/b.json',
    reason: 'Trigger file /home/triggers/b.json is not readable JSON',
    fix: 'fix the JSON in /home/triggers/b.json or delete it',
  };

  test('are one item for the install, listed in every project scope, naming each file, why and its fix', () => {
    expect(unreadTriggerFilesItems([])).toEqual([]);
    const [item, ...rest] = unreadTriggerFilesItems([file]);
    expect(rest).toEqual([]);
    expect(item).toMatchObject({ kind: 'unread_trigger_files', project: null, files: [file] });
    if (!item) throw new Error('no item');
    const project = projectRef('acme/widgets', null);
    expect(inQuery(item, { scope: { kind: 'project', project }, labels: {} })).toBe(true);
    expect(attentionItemWithoutRunLines(item).join('\n')).toContain(`fix: ${file.fix}`);
  });

  test("on a completed run's stop, say its hand-off may be incomplete, naming each file and its fix", async () => {
    const run: WorkflowRun = {
      origin: null,
      id: 'ended',
      workflow_name: 'plan',
      conversation_id: null,
      parent_conversation_id: null,
      codebase_id: null,
      status: 'completed',
      outcome: null,
      completed_outcome: 'planned',
      user_message: '',
      metadata: itemStoppedMetadata(null, { handOffIncomplete: [file] }),
      active_phase_started_at: null,
      started_at: new Date('2026-12-09T10:00:00.000Z'),
      completed_at: new Date('2026-12-09T11:00:00.000Z'),
      last_activity_at: null,
      working_path: null,
      user_id: null,
      parent_run_id: null,
      adopted_from_run_id: null,
      output_root: null,
      checkout_baseline: null,
      files_retired_at: null,
      item_id: 'item-1',
    };
    const item = await stoppedQueueItem(
      {
        getItem: async () => null,
        getItemPriority: async () => null,
        getProjectIdentity: async () => null,
        canBeShared: () => false,
        readCheckoutRefusal: async () => undefined,
        getWorkflowRunsByIds: async () => [],
        listEventsForRuns: async () => new Map(),
      },
      run
    );
    expect(item?.handOffIncomplete).toEqual([file]);
    expect(item?.cause).toBe(
      'its hand-off may be incomplete: a trigger file that may bind its end does not read'
    );
    if (!item) throw new Error('no item');
    const lines = attentionItemWithoutRunLines(item).join('\n');
    expect(lines).toContain('hand-off may be incomplete');
    expect(lines).toContain(`fix: ${file.fix}`);
  });
});

describe('a managed container an ended run left behind', () => {
  const failure = (runId: string | null) => ({
    envId: `env-${runId ?? 'none'}`,
    codebaseId: 'cb-1',
    runId,
    containerName: `archon-${runId ?? 'none'}`,
    error: 'Failed to remove: container archon-x: Cannot connect to the Docker daemon',
    failedAt: '2026-12-17T08:00:00.000Z',
  });
  const run = (id: string, status: WorkflowRun['status']): WorkflowRun => ({
    origin: null,
    id,
    workflow_name: 'boxed',
    conversation_id: null,
    parent_conversation_id: null,
    codebase_id: 'cb-1',
    status,
    outcome: null,
    completed_outcome: null,
    user_message: '',
    metadata: {},
    active_phase_started_at: null,
    started_at: new Date('2026-12-17T07:00:00.000Z'),
    completed_at: null,
    last_activity_at: null,
    working_path: null,
    user_id: null,
    parent_run_id: null,
    adopted_from_run_id: null,
    output_root: null,
    checkout_baseline: null,
    files_retired_at: null,
    item_id: null,
  });
  const runs = new Map([
    ['ended', run('ended', 'completed')],
    ['live', run('live', 'running')],
  ]);
  const store: ContainerLeakedItemStore = {
    getWorkflowRun: async id => runs.get(id) ?? null,
    getProjectIdentity: async () => ({
      id: 'cb-1',
      name: 'widgets',
      repository_url: null,
      default_cwd: join(getArchonWorkspacesPath(), 'widgets'),
      storage_key: null,
      kind: 'folder',
    }),
  };

  test("is listed for an ended run, naming the run, the container and the retry, in its project's scope", async () => {
    const items = await containerLeakedItems(store, [
      failure('ended'),
      failure('live'),
      failure(null),
    ]);
    // A live run's owner still holds its container: it is not listed.
    expect(items.map(item => item.container.envId)).toEqual(['env-ended', 'env-none']);
    const [ended, recordless] = items;
    expect(ended).toMatchObject({
      kind: 'container_leaked',
      ref: 'container-leaked:env-ended',
      leakedBy: { runId: 'ended', workflow: 'boxed' },
      container: { envId: 'env-ended', name: 'archon-ended' },
      pausedAt: '2026-12-17T08:00:00.000Z',
    });
    if (!ended || !recordless) throw new Error('no item');
    expect(ended.project?.name).toBe('widgets');
    const lines = attentionItemWithoutRunLines(ended).join('\n');
    expect(lines).toContain('Cannot connect to the Docker daemon');
    expect(lines).toContain('archon workflow release-container --run ended');
    expect(recordless.leakedBy).toBeNull();
    expect(attentionItemWithoutRunLines(recordless).join('\n')).toContain(
      'archon isolation cleanup --days 0'
    );
  });
});

test.each([
  ['with its time', '2027-01-01T00:00:00.000Z'],
  // As a stored listing that does not read gives it.
  ['without a time', null],
])('a search for left processes that fails is listed in every scope, %s and why', async (_, at) => {
  const [item] = await processesLeftItems(
    { getProjectIdentity: async () => null },
    { left: [], failure: { at, reason: 'no table today' } }
  );
  if (item === undefined) throw new Error('no item');
  expect(item).toMatchObject({ pausedAt: at, found: { state: 'unreadable' } });
  const project = { key: 'acme/widgets', codebaseId: null, name: 'widgets' };
  expect(inQuery(item, { scope: { kind: 'project', project }, labels: {} })).toBe(true);
  expect(attentionItemWithoutRunLines(item).join('\n')).toContain('no table today');
});

describe('a refused restart', () => {
  test('is worded as the restart of its run, with what failed, and offers the restart, not a trigger', async () => {
    const problem = "The binding starts nothing: workflow 'flaky' is not in this project.";
    const [item] = await refusedStartItems({
      listRefusedStarts: async () => [
        {
          startId: 'start-1',
          receiptId: 'receipt-1',
          bindingId: 'restart',
          hostId: 'host',
          workflow: 'flaky',
          itemKey: 'ITEM-1',
          refusal: { reason: 'launch_preparation_failed', problem },
          refusedAt: '2026-12-14T10:00:00.000Z',
          messages: null,
          causedBy: null,
          restartOf: 'run-1',
          timer: false,
          standsAlone: false,
          withdrawable: false,
          retryable: true,
          codebase: null,
          item: null,
        },
      ],
      getItemPriority: async () => null,
    });
    if (item === undefined) throw new Error('The refused restart is not listed.');
    expect(item.start.reasonText).toBe(`preparing its launch failed: ${problem}`);
    const lines = attentionItemWithoutRunLines(item).join('\n');
    expect(lines).toContain(
      `the restart of run run-1 (flaky) on item ITEM-1 was refused: preparing its launch failed: ${problem}`
    );
    expect(lines).toContain(
      'restart it again, which runs every step again, the completed ones too: archon workflow restart --run run-1'
    );
    for (const trigger of ['start retry', '(binding restart)', 'trigger file', 'fires again'])
      expect(lines).not.toContain(trigger);
  });
});

describe("a refused restart on its run's stop", () => {
  const refused = {
    receiptId: 'receipt-1',
    bindingId: 'restart',
    workflow: 'flaky',
    reason: 'workflow_unknown' as const,
    refusedAt: '2026-12-14T10:00:00.000Z',
    problem: "workflow 'flaky' is not in this project",
  };
  const store = {
    getItem: async () => ({ id: 'item-1', projectKey: 'p', key: 'ITEM-1', title: null }),
    getItemPriority: async () => null,
    getProjectIdentity: async () => null,
    canBeShared: () => false,
    readCheckoutRefusal: async () => undefined,
    getWorkflowRunsByIds: async () => [],
    listEventsForRuns: async () => new Map(),
  };
  const stoppedRun = (status: 'cancelled' | 'failed'): WorkflowRun => ({
    origin: null,
    id: 'run-1',
    workflow_name: 'flaky',
    conversation_id: null,
    parent_conversation_id: null,
    codebase_id: null,
    status,
    outcome: null,
    completed_outcome: null,
    user_message: '',
    metadata: itemStoppedMetadata(null, { refused: [refused] }),
    active_phase_started_at: null,
    started_at: new Date('2026-12-14T09:00:00.000Z'),
    completed_at: new Date('2026-12-14T09:30:00.000Z'),
    last_activity_at: null,
    working_path: null,
    user_id: null,
    parent_run_id: null,
    adopted_from_run_id: null,
    output_root: null,
    checkout_baseline: null,
    files_retired_at: null,
    item_id: 'item-1',
  });
  const restartCommand = 'archon workflow restart --run run-1';
  const count = (lines: string, part: string) => lines.split(part).length - 1;

  test.each(['cancelled', 'failed'] as const)(
    'on a %s run says the restart was refused and why, and offers one restart',
    async status => {
      const item = await stoppedQueueItem(store, stoppedRun(status));
      if (item === null) throw new Error('The stop is not listed.');
      expect(item).toMatchObject({ refused: [refused], restartable: true });
      // What failed stays on the card, as the refusal's own entry showed it.
      const why = `its workflow is not in the project or does not load: ${refused.problem}`;
      expect(item.cause).toBe(`its restart was refused: ${why}`);
      const lines = attentionItemWithoutRunLines(item).join('\n');
      expect(lines).toContain(
        `the restart of flaky was refused before launch at 2026-12-14T10:00:00.000Z: ${why}`
      );
      if (status === 'cancelled')
        expect(lines).toContain('flaky was cancelled; its restart was refused');
      expect(count(lines, restartCommand)).toBe(1);
      expect(lines).not.toContain('start retry');
    }
  );

  // Only `startAgainOf` reads the record here, so one that does not parse counts too.
  test.each([
    ['failed', { pr_head: { pr: { number: 7 }, commit: 'a'.repeat(40), ref: 'refs/pull/7/head' } }],
    ['failed', { pr_head: 'unreadable' }],
    ['cancelled', { pr_head: { pr: { number: 7 } } }],
  ] as const)(
    "on a %s run that started on a pull request's head offers no restart from its record: %j",
    async (status, prHead) => {
      const run = stoppedRun(status);
      const operatorStart = {
        resource_start: {
          receiptId: '0b6f3c1e-4a5d-4f6e-9a7b-1c2d3e4f5a6b',
          bindingId: OPERATOR_START_BINDING_ID,
        },
      };
      for (const [restart, metadata] of [
        ['binding', { error: 'boom', ...prHead }],
        ['binding', { ...run.metadata, ...prHead }],
        ['operator', { error: 'boom', ...prHead, ...operatorStart }],
        ['operator', { ...run.metadata, ...prHead, ...operatorStart }],
      ] as const) {
        const item = await stoppedQueueItem(store, { ...run, metadata });
        if (item === null) throw new Error('The stop is not listed.');
        expect(item.restartable).toBeUndefined();
        expect(item.restart).toBe(restart);
        const lines = attentionItemWithoutRunLines(item).join('\n');
        expect(lines).not.toContain('workflow restart');
        expect(lines).not.toContain('--supersedes');
        if (status === 'failed')
          expect(lines).toContain(`start it again with ${START_AGAIN_WITH[restart]}`);
      }
    }
  );

  test.each(['failed', 'cancelled'] as const)(
    'on a %s run whose source record cannot be read offers no restart from its record',
    async status => {
      const run = stoppedRun(status);
      const item = await stoppedQueueItem(store, {
        ...run,
        metadata: { ...run.metadata, workflow_source: 'not a record' },
      });
      if (item === null) throw new Error('The stop is not listed.');
      expect(item.restartable).toBeUndefined();
      expect(item.restart).toBeUndefined();
      expect(attentionItemWithoutRunLines(item).join('\n')).not.toContain('workflow restart');
    }
  );
});

describe('a refused start on an item that may end', () => {
  const refused = (receiptId: string, item: RefusedStart['item']): RefusedStart => ({
    startId: `start-of-${receiptId}`,
    receiptId,
    bindingId: 'build',
    hostId: 'host',
    workflow: 'build',
    itemKey: item?.key ?? 'ITEM-0',
    refusal: { reason: 'no_default_provider' },
    refusedAt: '2026-12-14T10:00:00.000Z',
    messages: null,
    causedBy: null,
    restartOf: null,
    timer: false,
    standsAlone: false,
    withdrawable: false,
    retryable: true,
    codebase: null,
    item,
  });
  const ended = { id: 'item-1', projectKey: 'acme/web', key: 'ITEM-1' };
  test("offers the end that hides it, naming the item's project and key", async () => {
    const [item] = await refusedStartItems({
      listRefusedStarts: async () => [refused('receipt-1', ended)],
      getItemPriority: async () => null,
    });
    if (item === undefined) throw new Error('The refused start is not listed.');
    expect(attentionItemWithoutRunLines(item).join('\n')).toContain(
      'or, when nothing more will happen on item ITEM-1, end it, which takes this start out of attention until work opens the item (once a later step has started there, it can be withdrawn instead): archon item end --project acme/web --item ITEM-1 --reason <why> --as <name>'
    );
  });
});

describe("a refused start's cause", () => {
  const base: RefusedStart = {
    startId: 'start-1',
    receiptId: 'receipt-1',
    bindingId: 'build',
    hostId: 'host',
    workflow: 'build',
    itemKey: 'ITEM-1',
    refusal: { reason: 'no_default_provider' },
    refusedAt: '2026-12-14T10:00:00.000Z',
    messages: null,
    causedBy: null,
    restartOf: null,
    timer: false,
    standsAlone: false,
    withdrawable: false,
    retryable: true,
    codebase: null,
    item: null,
  };
  const limit = {
    name: 'rounds',
    starts: 2,
    granted: 1,
    used: 3,
    bindingId: 'build',
    workflow: 'build',
  };
  const messages = {
    key: 'k',
    source: 'pager',
    count: 3,
    kept: 3,
    firstReceivedAt: '2026-12-14T09:00:00.000Z',
    lastReceivedAt: '2026-12-14T10:00:00.000Z',
  };
  const cases: [string, Partial<RefusedStart>, string][] = [
    ['a start at its limit', { refusal: { reason: 'start_limit', limit } }, 'rounds'],
    [
      'a start whose checkout was held',
      {
        refusal: {
          reason: 'checkout_refused',
          checkoutHeld: { runId: 'run-held', waitingFor: 'waits', itemKey: 'ITEM-2' },
        },
      },
      'archon workflow runs --item ITEM-2',
    ],
    ['refused messages', { itemKey: null, messages }, '3 messages'],
  ];
  test.each(cases)('is the line its entry opens with: %s', async (_, refused, names) => {
    const [item] = await refusedStartItems({
      listRefusedStarts: async () => [{ ...base, ...refused }],
      getItemPriority: async () => null,
    });
    if (item === undefined) throw new Error('The refused start is not listed.');
    expect(item.cause).toBe(attentionItemWithoutRunLines(item)[0]);
    expect(item.cause).toContain(names);
  });
});

describe('whether a failed run can be resumed', () => {
  const track = trackTempRoots();
  const failedRun = (record: Partial<WorkflowRun>): WorkflowRun => ({
    origin: null,
    id: 'run-9',
    workflow_name: 'build',
    conversation_id: null,
    parent_conversation_id: null,
    codebase_id: null,
    status: 'failed',
    outcome: null,
    completed_outcome: null,
    user_message: '',
    metadata: { error: 'boom', stop_reason: { reason: 'node_error' } },
    files_retired_at: null,
    working_path: track(mkdtempSync(join(tmpdir(), 'archon-failed-run-'))),
    active_phase_started_at: null,
    started_at: new Date('2026-12-14T10:00:00.000Z'),
    completed_at: new Date('2026-12-14T11:00:00.000Z'),
    last_activity_at: null,
    user_id: null,
    parent_run_id: null,
    adopted_from_run_id: null,
    output_root: null,
    checkout_baseline: null,
    item_id: null,
    ...record,
  });
  const released = (run: WorkflowRun) => new ResumeCheckoutReleasedError(run, undefined, true);
  const itemOf = async (
    run: WorkflowRun,
    readCheckoutRefusal: RunFailedItemStore['readCheckoutRefusal'] = async () => undefined
  ) => {
    const [item] = await runFailedItems({
      listRunFailures: async () => [{ run }],
      listEventsForRuns: async () => new Map(),
      getItem: async () => null,
      getItemPriority: async () => null,
      getProjectIdentity: async () => null,
      getWorkflowRunForAttention: async () => null,
      getHoldingItemEnd: async () => null,
      listItemLinks: async () => [],
      getItemMerge: async () => null,
      canBeShared: () => false,
      readCheckoutRefusal,
      getWorkflowRunsByIds: async () => [],
      getWorkflowRunItemIds: async () => [],
    });
    if (item === undefined || !('kind' in item)) throw new Error('The failed run is not listed.');
    return item;
  };
  const refusalOf = async (...read: Parameters<typeof itemOf>) =>
    (await itemOf(...read)).failed.resumeRefusal;

  test('it can while its record, checkout and source are there', async () => {
    expect(await refusalOf(failedRun({}))).toBeNull();
  });

  test('one on no item whose source record cannot be read offers no restart from its record', async () => {
    const item = await itemOf(
      failedRun({ metadata: { error: 'boom', workflow_source: 'not a record' } })
    );
    expect(item.restart).toBeUndefined();
    const lines = attentionItemWithoutRunLines(item).join('\n');
    expect(lines).not.toContain('workflow restart');
    expect(lines).toContain('--supersedes run-9');
  });

  test('each lasting refusal of a resume is named', async () => {
    const retired = failedRun({ files_retired_at: new Date('2026-12-15T00:00:00.000Z') });
    expect(await refusalOf(retired)).toBe('files_retired');
    const badSource = { error: 'boom', stop_reason: { reason: 'source_unavailable' } };
    expect(await refusalOf(failedRun({ metadata: badSource }))).toBe('source_unavailable');
    expect(await refusalOf(failedRun({ working_path: null }))).toBe('no_checkout');
    expect(await refusalOf(failedRun({ working_path: '/nowhere/run-9' }))).toBe('checkout_missing');
    const overBudget = { error: 'boom', stop_reason: { reason: 'budget_refused' } };
    expect(await refusalOf(failedRun({ metadata: overBudget }))).toBe('budget_refused');
    // A removed worktree is gone everywhere, so it is not reported as only missing here.
    const removed = failedRun({ working_path: '/nowhere/run-9' });
    expect(await refusalOf(removed, async () => released(removed))).toBe('checkout_released');
  });

  test('shortens a long error of a run without a terminal record, and says where the rest is', async () => {
    const error = `exit 3\n${'x'.repeat(5000)}\nfix it: run setup first`;
    const text = attentionItemWithoutRunLines(await itemOf(failedRun({ metadata: { error } })))[0];
    expect(text).toStartWith('build failed: exit 3 xxx');
    expect(text).toContain('characters left out; all of it: archon workflow get run-9]');
    expect(text).toEndWith('fix it: run setup first');
    expect(text!.length).toBeLessThan(800);
  });

  test('one whose stored source is gone cannot, though its record names no failure of it', async () => {
    const root = track(mkdtempSync(join(tmpdir(), 'archon-gone-source-')));
    const workflow_source = {
      version: 1,
      root: join(root, 'workflow-source', 'runs', 'run-9'),
      origin: root,
      captured_at: '2026-01-01T00:00:00.000Z',
      digest: 'digest',
      store_key: 'a'.repeat(64),
      file_count: 0,
      byte_count: 0,
    };
    expect(await refusalOf(failedRun({ metadata: { error: 'boom', workflow_source } }))).toBe(
      'source_unavailable'
    );
  });

  test('one another home started says which host to resume it on, and how', async () => {
    const workflow_source = {
      version: 1,
      root: '/elsewhere/workflow-source/runs/run-9',
      origin: '/elsewhere',
      captured_at: '2026-01-01T00:00:00.000Z',
      digest: 'digest',
      home_id: 'another-home',
      file_count: 0,
      byte_count: 0,
    };
    const execution_owner = { host: 'machine-a', pid: 1 };
    const item = await itemOf(failedRun({ metadata: { workflow_source, execution_owner } }));
    expect(item.failed).toMatchObject({ resumeRefusal: 'other_home', resumeHost: 'machine-a' });
    const way = attentionItemWithoutRunLines(item).find(line => line.includes('machine-a'));
    expect(way).toContain('archon workflow resume --run run-9');
  });

  test.skipIf(process.platform === 'win32')(
    'a checkout this host cannot read is left to the resume to report, and the list still reads',
    async () => {
      const loop = join(track(mkdtempSync(join(tmpdir(), 'archon-loop-'))), 'loop');
      symlinkSync(loop, loop);
      expect(await refusalOf(failedRun({ working_path: loop }))).toBeNull();
    }
  );
});

describe('a launch failure on a merged item', () => {
  const baseMs = Date.now();
  const handoffOf = (runId: string) => ({
    runId,
    branch: 'feat/x',
    commit: 'a'.repeat(40),
    lane: 'continue',
  });
  const makeRun = (id: string, overrides: Partial<WorkflowRun> = {}): WorkflowRun => ({
    origin: null,
    id,
    workflow_name: 'merge-watch',
    conversation_id: null,
    parent_conversation_id: null,
    codebase_id: null,
    status: 'failed',
    outcome: null,
    completed_outcome: null,
    user_message: '',
    metadata: {
      error:
        "Cannot adopt run 'build-1': neither its worktree nor its branch 'feat/x' still exists.",
      stop_reason: { reason: 'launch_failed' },
    },
    active_phase_started_at: null,
    started_at: new Date(baseMs + 60_000),
    completed_at: new Date(baseMs + 120_000),
    last_activity_at: null,
    working_path: null,
    user_id: null,
    parent_run_id: null,
    adopted_from_run_id: null,
    output_root: null,
    checkout_baseline: null,
    files_retired_at: null,
    item_id: 'item-1',
    ...overrides,
  });
  const launchFailedRun = (
    id: string,
    metadata: Record<string, unknown> = {},
    startedAt: Date = new Date(baseMs + 60_000)
  ): WorkflowRun =>
    makeRun(id, {
      metadata: {
        error:
          "Cannot adopt run 'build-1': neither its worktree nor its branch 'feat/x' still exists.",
        stop_reason: { reason: 'launch_failed' },
        ...metadata,
      },
      started_at: startedAt,
      completed_at: new Date(startedAt.getTime() + 10_000),
    });
  const mergeAt = new Date(baseMs);
  const merge = {
    change: 'https://github.com/acme/web/pull/7',
    commit: 'b'.repeat(40),
    at: mergeAt.toISOString(),
    recordedAt: new Date(baseMs + 5_000).toISOString(),
    via: 'engine' as const,
    fromRun: null,
  };
  const sourceRuns: Record<string, WorkflowRun> = {
    'build-pre-merge': makeRun('build-pre-merge', {
      workflow_name: 'build',
      status: 'completed',
      metadata: {},
      started_at: new Date(baseMs - 120_000),
      completed_at: new Date(baseMs - 60_000),
    }),
    'build-post-merge': makeRun('build-post-merge', {
      workflow_name: 'build',
      status: 'completed',
      metadata: {},
      started_at: new Date(baseMs + 10_000),
      completed_at: new Date(baseMs + 30_000),
    }),
    'build-at-merge': makeRun('build-at-merge', {
      workflow_name: 'build',
      status: 'completed',
      metadata: {},
      started_at: new Date(baseMs - 30_000),
      completed_at: new Date(baseMs),
    }),
    'build-no-end': makeRun('build-no-end', {
      workflow_name: 'build',
      status: 'running',
      metadata: {},
      started_at: new Date(baseMs - 120_000),
      completed_at: null,
    }),
    'build-other-item': makeRun('build-other-item', {
      workflow_name: 'build',
      status: 'completed',
      item_id: 'item-other',
      metadata: {},
      started_at: new Date(baseMs - 120_000),
      completed_at: new Date(baseMs - 60_000),
    }),
  };
  const listWith = (
    runs: WorkflowRun[],
    getItemMerge: () => Promise<
      typeof merge | { type: 'degraded'; reason: 'merge_unreadable'; itemId: string } | null
    >,
    runsById: Record<string, WorkflowRun> = sourceRuns
  ) =>
    runFailedItems({
      listRunFailures: async () => runs.map(run => ({ run })),
      listEventsForRuns: async () => new Map(),
      getItem: async () => ({ id: 'item-1', projectKey: 'acme/web', key: 'pr-7' }),
      getItemPriority: async () => null,
      getProjectIdentity: async () => null,
      getWorkflowRunForAttention: async id => runsById[id] ?? null,
      getHoldingItemEnd: async () => null,
      listItemLinks: async () => [],
      getItemMerge,
      canBeShared: () => false,
      readCheckoutRefusal: async () => undefined,
      getWorkflowRunsByIds: async () => [],
      getWorkflowRunItemIds: async () => [],
    });

  test('hides a restart started after the merge when its hand-off source run ended before the merge, while keeping post-merge hand-offs and unreadable sources listed', async () => {
    const restartAfterMerge = launchFailedRun(
      'run-restart-after-merge',
      { checkout_handoff: handoffOf('build-pre-merge') },
      new Date(baseMs + 60_000)
    );
    const postMergeNoHandoff = launchFailedRun('run-post-merge', {}, new Date(baseMs + 60_000));
    const postMergeHandoff = launchFailedRun(
      'run-handoff-post-merge',
      { checkout_handoff: handoffOf('build-post-merge') },
      new Date(baseMs + 60_000)
    );
    const atMergeHandoff = launchFailedRun(
      'run-handoff-at-merge',
      { checkout_handoff: handoffOf('build-at-merge') },
      new Date(baseMs + 60_000)
    );
    const missingSource = launchFailedRun(
      'run-handoff-missing-source',
      { checkout_handoff: handoffOf('missing-run') },
      new Date(baseMs + 60_000)
    );
    const unendedSource = launchFailedRun(
      'run-handoff-no-end',
      { checkout_handoff: handoffOf('build-no-end') },
      new Date(baseMs + 60_000)
    );
    const otherItemSource = launchFailedRun(
      'run-handoff-other-item',
      { checkout_handoff: handoffOf('build-other-item') },
      new Date(baseMs + 60_000)
    );
    const items = await listWith(
      [
        restartAfterMerge,
        postMergeNoHandoff,
        postMergeHandoff,
        atMergeHandoff,
        missingSource,
        unendedSource,
        otherItemSource,
      ],
      async () => merge
    );
    expect(items.map(item => ('ref' in item ? item.ref : item))).toEqual([
      'run-failed:run-post-merge',
      'run-failed:run-handoff-post-merge',
      'run-failed:run-handoff-at-merge',
      'run-failed:run-handoff-missing-source',
      'run-failed:run-handoff-no-end',
      'run-failed:run-handoff-other-item',
    ]);
  });

  test('keeps a checkout_handoff launch failure listed when the item is unmerged or its merge row is unreadable', async () => {
    const withHandoff = launchFailedRun('run-handoff', {
      checkout_handoff: handoffOf('build-pre-merge'),
    });
    expect(
      (await listWith([withHandoff], async () => null)).map(i => ('ref' in i ? i.ref : i))
    ).toEqual(['run-failed:run-handoff']);
    expect(
      (
        await listWith([withHandoff], async () => ({
          type: 'degraded',
          reason: 'merge_unreadable',
          itemId: 'item-1',
        }))
      ).map(i => ('ref' in i ? i.ref : i))
    ).toEqual(['run-failed:run-handoff']);
  });
});
