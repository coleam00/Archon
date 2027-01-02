import { expect, setSystemTime, test } from 'bun:test';
import {
  attentionQueueItemsForRun,
  type AttentionQueueItem,
  type AttentionQueueSource,
} from '@archon/workflows/attention-queue';
import type { WorkflowRun } from '@archon/workflows/schemas/workflow-run';
import { refusedStartLines } from '@archon/workflows/attention-text';
import { shellWord } from '@archon/paths/shell-word';
import { attentionWatchReader } from '@archon/workflows/attention-needs';
import type { AttentionStreamLine } from '@archon/workflows/attention-watch';
import { workflowEventCursor } from '@archon/workflows/store';
import {
  attentionItemLines,
  attentionListBlocks,
  attentionStreamText,
} from './workflow-attention-text';

const cursor = workflowEventCursor('c');
const run = { cursor, project: null, runId: 'run-1', workflow: 'deliver', parentRunId: null };
const base = {
  project: null,
  priority: false,
  revision: 1,
  labels: { merge: 'pr', pr: '42' },
  pausedAt: null,
};
const held = {
  id: 'run-1',
  workflow: 'deliver',
  parentRunId: null,
  fanOut: null,
  context: { artifactsDir: null, transcript: null, workingPath: null, branch: null },
};
const ask: Extract<AttentionQueueItem, { kind: 'ask' }> = {
  ...base,
  kind: 'ask',
  ref: 'run-1:occ-7',
  run: { ...held, node: 'decide', occurrence: 'occ-7' },
  message: '\nMerge pull request 42?\n\nEvidence: three paragraphs nobody reads in a list.',
  form: 'select',
  options: [
    { id: 'merge', does: 'Squash-merge it.', value: { nested: ['never', 'printed'] } },
    { id: 'hold', label: 'Hold' },
  ],
  recommendation: { option: 'merge', why: 'Review is ready.', confidence: 'high' },
};
const listed = (item: AttentionQueueItem): string => attentionItemLines(item, 'brief').join('\n');

test('an ask can be answered from its entry in the list alone', () => {
  const block = listed(ask);
  expect(block).toContain('deliver');
  expect(block).toContain('merge=pr');
  expect(block).toContain('Merge pull request 42?');
  expect(block).toContain('merge (high confidence). Review is ready.');
  expect(block).toContain('merge: Squash-merge it.');
  expect(block).toContain('Hold (hold)');
  expect(block).toContain('archon workflow answer --ref run-1:occ-7 --recommended');
  expect(block).toContain('archon workflow answer --ref run-1:occ-7 --choose merge');
  expect(block).toContain('archon workflow answer --ref run-1:occ-7 --choose hold');
  // The rest of the message and an option's value stay behind the pointer.
  expect(block).toContain('archon workflow attention run-1');
  expect(block).not.toContain('Evidence');
  expect(block).not.toContain('nested');
});

test('the single read prints the whole message, and an ask without a recommendation offers none to accept', () => {
  const { recommendation: _, ...unadvised } = ask;
  const block = attentionItemLines(unadvised, 'full').join('\n');
  expect(block).toContain('Evidence: three paragraphs');
  expect(block).not.toContain('--recommended');
  expect(block).toContain('answer --ref run-1:occ-7');
});

test.each([
  ['message', 'archon workflow answer --ref run-1:occ-7 --text <your answer>'],
  ['approval', 'archon workflow answer --ref run-1:occ-7 --choose merge'],
  ['multi_select', 'archon workflow answer --ref run-1:occ-7 --choose merge [--choose <id>]'],
] as const)('a %s ask names the command that answers its form', (form, answer) => {
  const { recommendation: _, ...unadvised } = ask;
  expect(listed({ ...unadvised, form })).toContain(answer);
});

test('the list shows one entry per provider limit, naming each run it holds and how to retry it', () => {
  const limited = (
    id: string,
    provider: string | undefined
  ): Extract<AttentionQueueItem, { kind: 'usage_limit' }> => ({
    ...base,
    labels: {},
    kind: 'usage_limit',
    ref: id,
    run: { ...held, id, node: `node-${id}` },
    resetAt: `2026-11-27T10:00:00.000Z`,
    ...(provider === undefined ? {} : { provider }),
  });
  const blocks = attentionListBlocks([
    limited('a', 'claude'),
    ask,
    limited('b', 'codex'),
    limited('c', 'claude'),
    limited('d', undefined),
    limited('e', undefined),
  ]).map(block => block.join('\n'));
  // Each provider's limit is one entry, at its first run's place; other items stay their own,
  // and so does each wait that recorded no provider, since nothing says they share a limit.
  expect(blocks).toHaveLength(5);
  const [claude, asked, codex, unrecorded, alsoUnrecorded] = blocks;
  expect(asked).toContain('Merge pull request 42?');
  expect(claude).toContain('claude usage or rate limit, holding 2 runs');
  for (const id of ['a', 'c']) {
    expect(claude).toContain(`node-${id}: tries again by itself at 2026-11-27T10:00:00.000Z`);
    expect(claude).toContain(`archon workflow resume --run ${id}`);
  }
  expect(claude).not.toContain('node-b');
  expect(codex).toContain('codex usage or rate limit, holding 1 run');
  for (const [block, id] of [
    [unrecorded, 'd'],
    [alsoUnrecorded, 'e'],
  ] as const) {
    expect(block).toContain('usage or rate limit (provider not recorded), holding 1 run');
    expect(block).toContain(`archon workflow resume --run ${id}`);
  }
  // The single read names the provider too.
  expect(attentionItemLines(limited('a', 'claude'), 'full').join('\n')).toContain(
    'node-a: claude usage or rate limit reached'
  );
});

test('a limit is one per credential, names the credential that ran out and how to switch it', () => {
  const limited = (
    id: string,
    name: string
  ): Extract<AttentionQueueItem, { kind: 'usage_limit' }> => ({
    ...base,
    labels: {},
    kind: 'usage_limit',
    ref: id,
    run: { ...held, id, node: `node-${id}` },
    resetAt: `2026-11-27T10:00:00.000Z`,
    provider: 'claude',
    credential: { vendor: 'anthropic', source: 'archon', name },
    switchWith: { operation: 'credentialUse', vendor: 'anthropic' },
  });
  const blocks = attentionListBlocks([
    limited('a', 'work'),
    limited('b', 'personal'),
    limited('c', 'work'),
  ]).map(block => block.join('\n'));
  expect(blocks).toHaveLength(2);
  const [work, personal] = blocks;
  expect(work).toContain(
    "claude usage or rate limit on anthropic credential 'work', holding 2 runs"
  );
  expect(personal).toContain("on anthropic credential 'personal', holding 1 run");
  for (const block of blocks)
    expect(block).toContain('archon credential use --vendor anthropic --name <name>');
  expect(attentionItemLines(limited('a', 'work'), 'full').join('\n')).toContain(
    'archon credential use --vendor anthropic --name <name>'
  );
});

test("a limit on the provider's own login says to store a credential before switching", () => {
  const item: Extract<AttentionQueueItem, { kind: 'usage_limit' }> = {
    ...base,
    labels: {},
    kind: 'usage_limit',
    ref: 'a',
    run: { ...held, id: 'a', node: 'node-a' },
    resetAt: '2026-11-27T10:00:00.000Z',
    provider: 'claude',
    credential: { vendor: 'anthropic', source: 'native' },
    switchWith: { operation: 'credentialUse', vendor: 'anthropic' },
  };
  for (const text of [
    attentionItemLines(item, 'full').join('\n'),
    attentionListBlocks([item]).join('\n'),
  ]) {
    const store = text.indexOf('archon ai key set anthropic --name <name>');
    expect(store).toBeGreaterThan(-1);
    expect(text).toContain('archon ai login anthropic --name <name>');
    expect(text.indexOf('archon credential use --vendor anthropic')).toBeGreaterThan(store);
  }
});

test.each([
  ['by key and title', { title: 'Fix the login redirect' }, '  item pr-44: Fix the login redirect'],
  ['by its key alone when it has no title', {}, '  item pr-44'],
  ['by its key alone when its title is null', { title: null }, '  item pr-44'],
  ['not at all when it is about none', undefined, ''],
])('a heading names the item its entry is about %s', (_case, titled, named) => {
  const about = {
    ...base,
    labels: {},
    ...(titled && { item: { id: 'i-1', projectKey: 'acme/web', key: 'pr-44', ...titled } }),
  };
  const limited: AttentionQueueItem = {
    ...about,
    kind: 'usage_limit',
    ref: 'run-1',
    run: { ...held, node: 'build' },
    resetAt: '2026-11-27T10:00:00.000Z',
    provider: 'claude',
  };
  const heldHeading = `  run-1  deliver  (no project)${named}  pause time not recorded`;
  expect(attentionItemLines(limited, 'full')[0]).toBe(heldHeading);
  // A limit's entry names each run it holds by the same heading, one level in.
  expect(attentionListBlocks([limited])[0]).toContain(`  ${heldHeading}`);
  const { run: _, ...withoutRun } = ask;
  expect(attentionItemLines({ ...withoutRun, ...about, ref: 'ask:1' }, 'brief')[0]).toBe(
    `  ask:1  open ask  (no project)${named}  opened time not recorded`
  );
});

test('a sub-run whose worktree was removed offers no resume, and says how to start its parent again', async () => {
  const resumeAt = '2026-11-25T09:00:00.000Z';
  const removed = {
    id: 'run-1',
    workflow_name: 'deliver',
    status: 'paused',
    codebase_id: null,
    parent_run_id: 'parent-1',
    item_id: null,
    output_root: null,
    working_path: '/worktrees/gone',
    metadata: {
      continuation_given_up: {
        reason: 'checkout_gone',
        at: '2026-11-25T09:03:00.000Z',
        attempts: 1,
        path: '/worktrees/gone',
        cursor: { kind: 'wait', nodeId: 'delay', resumeAt },
      },
    },
  } as unknown as WorkflowRun;
  const source = {
    store: {
      getWorkflowRunForAttention: async () => null,
      getWorkflowRun: async () => ({ parent_run_id: null, metadata: {} }),
    },
    branchOf: async () => null,
  } as unknown as AttentionQueueSource;
  const [item] = await attentionQueueItemsForRun(source, removed);
  if (item === undefined) throw new Error('the run gave no item');
  for (const block of [listed(item), attentionItemLines(item, 'full').join('\n')]) {
    expect(block).toContain('archon workflow restart --run parent-1');
    expect(block).toContain('Abandon: `archon workflow abandon --run run-1`');
    expect(block).not.toContain('archon workflow resume');
  }
});

test('an unreadable item and a lost owner offer only the moves that apply', () => {
  const unreadable = listed({
    ...base,
    kind: 'unreadable',
    ref: 'run-1',
    run: held,
    reason: 'paused_without_wait',
    detail: 'detail',
    moves: (['resume', 'abandon'] as const).map(action => ({
      action,
      via: 'server',
      command: `archon workflow ${action} --run run-1`,
    })),
  });
  expect(unreadable).toContain('Resume: `archon workflow resume --run run-1`');
  expect(unreadable).toContain('Abandon: `archon workflow abandon --run run-1`');
  const stopRequested = { at: '2026-12-01T10:00:00.000Z', by: null };
  for (const facts of [
    { observedStatus: 'running', stopRequested },
    { observedStatus: 'pending' },
  ] as const) {
    const lostItem = { ...base, kind: 'owner_lost', ref: 'run-1', run: held, ...facts } as const;
    expect(listed(lostItem)).toContain('archon workflow abandon --run run-1');
    expect(listed(lostItem)).not.toContain('resume');
  }
  const lost = listed({
    ...base,
    kind: 'owner_lost',
    ref: 'run-1',
    item: { id: 'item-row', projectKey: 'acme/web', key: 'issue-7' },
    run: held,
    observedStatus: 'paused',
  });
  expect(lost).toContain('item issue-7');
  expect(lost).toContain('archon workflow resume --run run-1');
  expect(lost).toContain('archon workflow abandon --run run-1');
  // A pending start no process runs is started by its request, not resumed.
  const unstarted = listed({
    ...base,
    kind: 'owner_lost',
    ref: 'run-1',
    run: held,
    observedStatus: 'pending',
    start: { requestId: 'run-1', hostId: 'h1' },
  });
  expect(unstarted).toContain('archon start execute run-1 --host h1');
  expect(unstarted).toContain('archon workflow abandon --run run-1');
  expect(unstarted).not.toContain('resume');
});

test('an item no run holds is named by its ref and answered by it, not by a run command', () => {
  const { run: _, ...withoutRun } = ask;
  const block = listed({
    ...withoutRun,
    ref: 'ask:1',
    context: 'Review passed.\nMerging now blocks the Friday deploy.',
  });
  expect(block).toContain('ask:1');
  expect(block).toContain('Merge pull request 42?');
  expect(block).toContain('option merge: Squash-merge it.');
  expect(block).toContain('archon workflow answer --ref ask:1 --choose <option>');
  expect(block).toContain('context: Review passed.');
  expect(block).toContain('Merging now blocks the Friday deploy.');
  // An open ask, not a paused run, with the item it belongs to and its whole question.
  const long = `Merge pull request 42 ${'and its follow-up '.repeat(20)}now?`;
  const about = attentionItemLines(
    {
      ...withoutRun,
      ref: 'ask:2',
      message: long,
      item: { id: 'item-row', projectKey: 'acme/widgets', key: 'issues/42' },
    },
    'brief'
  ).join('\n');
  expect(about).toContain('ask:2  open ask');
  expect(about).toContain('item issues/42');
  expect(about).toContain(long);
  expect(about).not.toContain('paused');
});

test('an ask with no recommendation says it has none and offers none to accept', () => {
  const { run: _, recommendation: _none, ...withoutRun } = ask;
  const block = listed({
    ...withoutRun,
    ref: 'ask:3',
    askedIn: { runId: 'run-plan', workflow: 'plan' },
  });
  expect(block).toContain('recommended: none (choose an option)');
  expect(block).not.toContain('--recommended');
  expect(block).toContain('archon workflow answer --ref ask:3 --choose <option>');
  const reasoned = listed({
    ...withoutRun,
    ref: 'ask:3',
    askedIn: { runId: 'run-plan', workflow: 'plan' },
    noRecommendation: 'Only you can weigh the deadline.',
  });
  expect(reasoned).toContain('no recommendation: Only you can weigh the deadline.');
  expect(reasoned).not.toContain('recommended: none');
});

test('a refused start names its item, its reason and what moves it on', () => {
  const start = {
    receiptId: 'r-1',
    bindingId: 'build',
    hostId: 'h1',
    workflow: 'build',
    itemKey: 'issue-1',
  };
  const lines = (
    reason: string,
    limit?: {
      name: string;
      starts: number;
      granted: number;
      used: number;
      bindingId: string;
      workflow: string;
    },
    retryable = false
  ) =>
    attentionItemLines(
      {
        ...base,
        kind: 'refused_start',
        ref: 'refused:r-1:build',
        start: {
          startId: null,
          ...start,
          reason,
          reasonText: reason,
          ...(limit === undefined ? {} : { limit }),
          retryable,
        },
      },
      'brief'
    ).join('\n');
  const provider = lines('no_default_provider');
  expect(provider).toContain('refused start');
  expect(provider).toContain('on item issue-1');
  expect(provider).toContain('archon ai default <provider>');
  expect(provider).toContain('archon start inspect r-1');
  // It says how it clears: a run of its workflow on the item, or its binding firing again.
  expect(provider).toContain(
    'this start clears when a run of build starts on item issue-1, or when binding build fires again and starts it'
  );
  expect(provider).toContain(
    'archon workflow run --workflow build --project <project> --item issue-1'
  );
  // A start refused after it was recorded, whose start is not kept, has none to start again,
  // and the text says so without claiming it was refused while its inputs were mapped.
  expect(provider).toContain(
    'archon start retry does not apply: it was refused after its start was recorded, but that start is not kept'
  );
  expect(provider).not.toContain('archon start retry --start r-1');
  // A start that recorded one is offered the retry, whatever its source.
  expect(lines('no_default_provider', undefined, true)).toContain(
    'start it again from its recorded start: archon start retry --start r-1 --binding build'
  );
  const rounds = {
    name: 'rounds',
    starts: 1,
    granted: 0,
    used: 1,
    bindingId: 'build',
    workflow: 'build',
  };
  const limited = lines('start_limit', rounds);
  expect(limited).toContain("start limit 'rounds': 1 of 1 starts used");
  // Retry is named exactly when it accepts the receipt, at a limit too.
  expect(limited).not.toContain('archon start retry --start r-1');
  // Past a used limit the retry is an admin's grant: a plain one is refused there again.
  expect(lines('start_limit', rounds, true)).toContain(
    "one more start: an answer to an asks-settled binding that grants 'rounds', or an admin's archon start retry --start r-1 --binding build --grant"
  );
  // A code a newer binary wrote reads as it is.
  expect(lines('a_newer_code')).toContain('a_newer_code');
  // A linked start names the run on another item that caused it.
  const linked = attentionItemLines(
    {
      ...base,
      kind: 'refused_start',
      ref: 'refused:r-1:build',
      start: {
        startId: null,
        ...start,
        reason: 'no_default_provider',
        reasonText: 'no default AI provider is set',
        causedBy: { runId: 'run-7', workflow: 'deliver' },
        retryable: true,
      },
    },
    'brief'
  ).join('\n');
  expect(linked.split('\n')).toContainEqual(
    expect.stringMatching(/^\s*caused by the end of run run-7 \(deliver\)$/)
  );
  expect(linked).toContain(
    'archon workflow run --workflow build --project <project> --item issue-1'
  );
  expect(linked).toContain("closing run run-7's stop does not clear this");
  // A start a run caused is retried from its receipt once its cause is fixed.
  expect(linked).toContain(
    'start it again from its recorded start: archon start retry --start r-1 --binding build'
  );
});

test('a lost preparation names its start and the recovery that returns it to pending', () => {
  const block = attentionItemLines(
    {
      ...base,
      kind: 'preparation_lost',
      ref: 'preparing:r-1:build',
      start: {
        startId: null,
        receiptId: 'r-1',
        bindingId: 'build',
        hostId: 'h1',
        workflow: 'build',
        itemKey: 'issue-1',
        ownerId: 'o-1',
      },
    },
    'brief'
  ).join('\n');
  expect(block).toContain('preparer gone');
  expect(block).toContain('on item issue-1');
  expect(block).toContain(
    'archon start recover-preparation --start r-1 --binding build --owner o-1 --yes'
  );
  expect(block).toContain('archon trigger drain --host h1');
});

test('a lost preparation whose binding does not read says so before its recovery', () => {
  const block = attentionItemLines(
    {
      ...base,
      kind: 'preparation_lost',
      ref: 'preparing:r-1:build',
      start: {
        startId: null,
        receiptId: 'r-1',
        bindingId: 'build',
        hostId: 'h1',
        workflow: null,
        itemKey: null,
        ownerId: 'o-1',
        unread: 'row r-1 build is no JSON',
      },
    },
    'brief'
  ).join('\n');
  expect(block).toContain(
    'its binding does not read, so repair it first: row r-1 build is no JSON'
  );
});

test('an unreadable queued start names what it holds and the withdrawal that frees it', () => {
  const block = attentionItemLines(
    {
      ...base,
      kind: 'unreadable_start',
      ref: 'unreadable-start:q-1',
      start: { requestId: 'q-1', resource: 'pool', hostId: 'h1', behind: 2 },
    },
    'brief'
  ).join('\n');
  expect(block).toContain('unreadable start');
  expect(block).toContain('the 2 starts queued behind it wait');
  expect(block).toContain('archon start withdraw --start q-1');
});

test('a failed observing run names its reason and each way to clear it', () => {
  const block = attentionItemLines(
    {
      ...base,
      kind: 'run_failed',
      ref: 'run-failed:run-9',
      item: { id: 'i-1', projectKey: 'acme/web', key: 'pr-7' },
      failedIn: { runId: 'run-9', workflow: 'inspect' },
      failed: { error: 'the provider refused the request', resumeRefusal: null },
      restart: 'record',
    },
    'brief'
  ).join('\n');
  expect(block).toContain('run-failed:run-9  run failed');
  expect(block).toContain('item pr-7');
  expect(block).toContain('inspect failed: the provider refused the request');
  for (const clears of ['restart --run run-9', 'resume --run run-9', 'abandon --run run-9'])
    expect(block).toContain(`archon workflow ${clears}`);
});

test("a launch failure on a pull request's head offers only what the engine accepts", () => {
  const block = attentionItemLines(
    {
      ...base,
      kind: 'run_failed',
      ref: 'run-failed:run-11',
      item: { id: 'i-1', projectKey: 'acme/web', key: 'pr-7' },
      failedIn: { runId: 'run-11', workflow: 'review' },
      failed: { error: 'launch failed before the first node', resumeRefusal: 'no_checkout' },
      restart: 'binding',
    },
    'brief'
  ).join('\n');
  expect(block).not.toContain('restart --run');
  expect(block).toContain('a new event its binding matches');
  // It failed before its checkout was prepared, so resume is refused too.
  expect(block).not.toContain('workflow resume');
  expect(block).toContain('archon workflow abandon --run run-11');
});

test('a failed run on no item says so and names no item to read', () => {
  const block = attentionItemLines(
    {
      ...base,
      kind: 'run_failed',
      ref: 'run-failed:run-10',
      failedIn: { runId: 'run-10', workflow: 'nightly' },
      failed: { error: 'exit 1', resumeRefusal: null },
      restart: 'record',
    },
    'brief'
  ).join('\n');
  expect(block).toContain('run-failed:run-10  run failed');
  expect(block).toContain('nightly failed: exit 1');
  expect(block).toContain('it ran on no item');
  expect(block).not.toContain('archon item get');
  expect(block).toContain('archon workflow resume --run run-10');
});

test('a stopped item names its stage and outcome, and its commands work from any directory', () => {
  // The item key as the operator's shell reads it: one word, whatever it holds.
  const release = shellWord('release 1');
  const stopped: Extract<AttentionQueueItem, { kind: 'stopped' }> = {
    ...base,
    kind: 'stopped',
    ref: 'stopped:run-9',
    item: { id: 'i-1', projectKey: 'acme/web', key: 'release 1' },
    stoppedIn: { runId: 'run-9', workflow: 'deliver', outcome: 'replan' },
    summary: 'The plan missed the schema change.',
    restart: 'record',
  };
  const block = attentionItemLines(stopped, 'brief').join('\n');
  expect(block).toContain("deliver ended as 'replan'");
  expect(block).toContain('The plan missed the schema change.');
  // Read through the run, and started by its project, whatever the reader's directory.
  expect(block).toContain('archon item get --run run-9');
  // Each value one shell word, whatever it holds.
  expect(block).toContain(
    `archon workflow run --workflow <workflow> --project acme/web --item ${release}`
  );
  // `workflow run` takes its project from `--project`; a `--cwd` would decide nothing.
  expect(block).not.toContain('--cwd');
  // Or the operator ends it, which is the other decision that closes it, naming its project.
  expect(block).toContain(
    `archon item end --project acme/web --item ${release} --reason <why> --as <name>`
  );

  // A run whose asks or waits closed with nothing after it recorded no summary and no outcome.
  const settled = attentionItemLines(
    { ...stopped, stoppedIn: { runId: 'run-9', workflow: 'plan', outcome: null }, summary: null },
    'brief'
  ).join('\n');
  expect(settled).toContain(
    'plan ended; no step followed it and nothing it left (an ask or a wait) is still open'
  );
  // A cancelled or abandoned run says so, not that it ended.
  const cancelled = attentionItemLines(
    {
      ...stopped,
      stoppedIn: { runId: 'run-9', workflow: 'build', outcome: null },
      summary: null,
      cancelled: true,
    },
    'brief'
  ).join('\n');
  expect(cancelled).toContain('build was cancelled; no step followed it');
  expect(cancelled).toContain(`archon item end --project acme/web --item ${release}`);

  // A failed run: its error, its resume, the restart from its record, and the item's end.
  const failed = attentionItemLines(
    {
      ...stopped,
      stoppedIn: { runId: 'run-9', workflow: 'check', outcome: null },
      summary: null,
      failed: { error: '(exec_failed) no pr input given', resumeRefusal: null },
      restartable: true,
    },
    'brief'
  ).join('\n');
  expect(failed).toContain('check failed: (exec_failed) no pr input given');
  expect(failed).toContain('archon workflow restart --run run-9');
  expect(failed).toContain(
    'archon workflow run --workflow check --project acme/web --supersedes run-9 --input'
  );
  expect(failed).toContain(
    "or end the item, which closes this: archon item end --project acme/web --item 'release 1' --reason <why> --as <name>"
  );
  // One that failed with an unknown outcome names the nodes and is resumed or abandoned: a
  // restart would not close it, and with no item there is no item to read.
  const { item: _item, ...withoutItem } = stopped;
  const unknown = attentionItemLines(
    {
      ...withoutItem,
      stoppedIn: { runId: 'run-9', workflow: 'check', outcome: null },
      summary: null,
      failed: { error: null, outcomeUnknown: ['fan__b__write'], resumeRefusal: null },
    },
    'brief'
  ).join('\n');
  expect(unknown).toContain('fan__b__write');
  expect(unknown).toContain('archon workflow resume --run run-9');
  expect(unknown).toContain('archon workflow abandon --run run-9');
  expect(unknown).not.toContain('restart --run');
  expect(unknown).not.toContain('archon item get');

  // Stopped by a start refused at its limit: it names the limit and starts that workflow.
  const limited = attentionItemLines(
    {
      ...stopped,
      limit: {
        name: 'build-rounds',
        starts: 2,
        granted: 1,
        used: 3,
        bindingId: 'b',
        workflow: 'build',
        receiptId: 'r-limit',
      },
    },
    'brief'
  ).join('\n');
  expect(limited).toContain("'build-rounds'");
  // A start refused onto a stop was caused by its run, so retry accepts it.
  expect(limited).toContain('archon start retry --start r-limit');
  expect(limited).toContain('3 of 3');
  expect(limited).toContain(
    `archon workflow run --workflow build --project acme/web --item ${release}`
  );

  // A refused start says what was refused, never that nothing started: a sibling may have.
  const refusal = (bindingId: string) => ({
    receiptId: `r-${bindingId}`,
    bindingId,
    workflow: 'triage',
    reason: 'no_default_provider' as const,
    refusedAt: '2026-11-25T08:00:00.000Z',
  });
  const one = attentionItemLines({ ...stopped, refused: [refusal('a')] }, 'brief').join('\n');
  expect(one).toContain("deliver ended as 'replan'; a start it caused was refused");
  expect(one).not.toContain('nothing started');
  // Each refused start names the command that starts it again from its receipt.
  expect(one).toContain('archon start retry --start r-a');
  const two = attentionItemLines(
    { ...stopped, refused: [refusal('a'), refusal('b')] },
    'brief'
  ).join('\n');
  expect(two).toContain('2 starts it caused were refused');
});

test('a missing file setting points the fix at whoever owns the value', () => {
  const refused = (origin: 'supplied' | 'project', settingsFile?: string) =>
    refusedStartLines([
      {
        receiptId: 'r-1',
        bindingId: 'build',
        workflow: 'chain-build',
        reason: 'file_setting_missing',
        refusedAt: '2026-11-25T00:00:00.000Z',
        fileSetting: { setting: 'policy', path: '/p/docs/policy.md', origin, settingsFile },
      },
    ]).join('\n');
  // A supplied value beats the project file, so editing that file would not clear it.
  expect(refused('supplied')).not.toContain('.archon/packs');
  expect(refused('project')).toContain('.archon/packs');
  expect(refused('project')).not.toContain('base branch');
  // Read from the base: an edit committed only in the checkout would not reach the start.
  const fromBase = refused('project', '.archon/packs/chain.yaml (on origin/dev at abc)');
  expect(fromBase).toContain('(value from .archon/packs/chain.yaml (on origin/dev at abc))');
  expect(fromBase).toContain('on the base branch, add the file');
});

test('a stall names its node, how long it was quiet, each open call and how to end it', () => {
  setSystemTime(new Date('2026-12-07T06:00:00.000Z'));
  const call = {
    startedAt: '2026-12-07T02:30:00.000Z',
    lastProgressAt: '2026-12-07T02:40:00.000Z',
  };
  const stall: AttentionQueueItem = {
    ...base,
    labels: {},
    kind: 'stalled',
    ref: 'run-1:stream',
    pausedAt: '2026-12-07T05:55:00.000Z',
    run: { ...held, node: 'inspect' },
    provider: 'codex',
    quietSince: '2026-12-07T02:40:00.000Z',
    calls: [
      { ...call, toolCallId: 'call-1', name: 'shell', title: 'find /\n-name zod' },
      { ...call, toolCallId: 'call-2', name: 'web_search', startedAt: '2026-12-07T05:00:00.000Z' },
    ],
  };
  try {
    const blocks = attentionListBlocks([stall]).map(block => block.join('\n'));
    expect(blocks).toHaveLength(1);
    for (const block of blocks)
      for (const fact of [
        'inspect',
        '3h 20m',
        'shell: find / -name zod (running 3h 30m)',
        'web_search (running 1h 0m)',
        'archon workflow end-turn --run run-1',
      ])
        expect(block).toContain(fact);
  } finally {
    setSystemTime();
  }
});

/** What others can write into a field: line breaks of every kind, and an escape code. */
const FOREIGN = 'a\nlook  run-9\r\u2028b\u001b[2Jc';
const { run: _run, ...askWithoutRun } = ask;
const item = { id: 'i-1', projectKey: 'acme/web', key: 'issue-7' };
const closed = {
  type: 'resolved',
  cursor,
  project: null,
  ref: 'ask:1',
  workflow: null,
  parentRunId: null,
  occurrence: null,
} as const;
const entry = (item: AttentionQueueItem): AttentionStreamLine => ({
  type: 'attention',
  ...run,
  snapshot: false,
  item,
});
/** The watch's text for `line`, as the command builds it. */
function watched(line: AttentionStreamLine): string {
  const classified = attentionWatchReader('protocol')(line);
  if (classified === undefined || classified.type === 'error' || classified.type === 'ready')
    throw new Error(`${line.type} has no watch text of its own`);
  return attentionStreamText(classified) ?? '';
}

test.each<[string, AttentionStreamLine, string[]]>([
  ['a question of a run', entry({ ...ask, item }), ['answer', 'run-1:occ-7', 'issue-7']],
  [
    'a question no run holds',
    entry({ ...askWithoutRun, ref: 'ask:1', message: FOREIGN, item: { ...item, key: FOREIGN } }),
    ['answer', 'ask:1', 'a look run-9 b [2Jc'],
  ],
  [
    'a stopped item',
    entry({
      ...base,
      kind: 'stopped',
      ref: 'stopped:run-9',
      item,
      stoppedIn: { runId: 'run-9', workflow: FOREIGN, outcome: 'replan' },
      summary: FOREIGN,
      restart: 'record',
    }),
    ['look', 'stopped:run-9', 'issue-7'],
  ],
  [
    'a failed run on no item',
    entry({
      ...base,
      kind: 'run_failed',
      ref: 'run-failed:run-9',
      failedIn: { runId: 'run-9', workflow: 'nightly' },
      failed: { error: FOREIGN, resumeRefusal: null },
      restart: 'record',
    }),
    ['look', 'run-failed:run-9'],
  ],
  [
    'an answer',
    {
      ...closed,
      reason: 'answered',
      answeredVia: 'cli',
      answeredBy: { declared: FOREIGN },
      answeredByProof: 'declared',
      answeredFromRun: { runId: 'run-9', nodePath: 'triage.decide' },
      answeredAt: null,
    },
    ['nothing', 'ask:1'],
  ],
  ['a withdrawal', { ...closed, reason: 'withdrawn' }, ['nothing', 'ask:1']],
  [
    'the close of an entry whose run may still need someone',
    { type: 'resolved', ...run, ref: 'run-1', occurrence: null, reason: 'withdrawn' },
    ['nothing', 'run-1'],
  ],
  [
    'a replacement',
    { ...closed, reason: 'replaced', replacedByRunId: 'run-9' },
    ['nothing', 'ask:1'],
  ],
  ['an entry gone', { ...closed, reason: 'no_longer_listed' }, ['nothing', 'ask:1']],
  [
    'an entry the filter dropped',
    { type: 'unmatched', ...run, ref: 'run-1:occ-7', occurrence: 'occ-7', revision: 2 },
    ['nothing', 'run-1:occ-7'],
  ],
  [
    'a failed run with several reasons',
    {
      type: 'terminal',
      ...run,
      workflow: FOREIGN,
      status: 'failed',
      outcome: null,
      cause: { node: 'build', errorClass: 'exec_failed' },
      reason: [FOREIGN, 'the second reason'],
    },
    ['look', 'run-1'],
  ],
  ['a resumed run', { type: 'resumed', ...run, status: 'running' }, ['nothing', 'run-1']],
  [
    'a notice',
    {
      type: 'notice',
      ...run,
      node: null,
      at: '2026-12-01T10:00:00.000Z',
      text: FOREIGN,
      labels: {},
    },
    ['nothing', 'run-1'],
  ],
  [
    'a lost owner',
    { type: 'owner_lost', ...run, observedStatus: 'running', item: 'issue-7' },
    ['look', 'run-1', 'issue-7'],
  ],
  ['an unreadable run', { type: 'degraded', cursor, reason: 'run_unreadable' }, ['look']],
  ['a watch that cannot read', { type: 'degraded', reason: 'not_reading' }, ['look']],
  ['a watch that reads again', { type: 'reading', cursor }, ['nothing']],
])('the watch prints %s as one line that starts with what to do and its name', (_, line, lead) => {
  const text = watched(line);
  // No line break, escape code or other character that moves the cursor.
  expect(text).not.toMatch(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u);
  const fields = text.split('  ');
  // The lead, then one field that says what it is about.
  expect(fields).toHaveLength(lead.length + 1);
  expect(fields.slice(0, lead.length)).toEqual(lead);
  // A close speaks for its entry only: the run it names can still need someone.
  expect(text).not.toContain('no longer needs attention');
});

test('a watch line shows that a question was cut, and never cuts its ref', () => {
  const ref = `ask:${'0123456789'.repeat(30)}`;
  const long = 'Merge it now? '.repeat(100);
  for (const message of [long, 'Merge it?\n\nThe evidence.']) {
    const text = watched(entry({ ...askWithoutRun, ref, message }));
    expect(text.split('  ')[1]).toBe(ref);
    expect(text).toEndWith('…');
    expect(text.length).toBeLessThan(ref.length + 250);
  }
  expect(watched(entry({ ...askWithoutRun, ref, message: 'Merge it?' }))).not.toContain('…');
});
