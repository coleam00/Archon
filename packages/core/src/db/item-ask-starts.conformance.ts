/**
 * Conformance for the starts a settled set causes, on the SQL stores: the write that
 * settles a set writes the receipt of each `on.asksSettled` binding it matches, once, and
 * a set that does not settle, or a close that cannot write its starts, writes none.
 */
import { expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { removeTempTree } from '@archon/paths/test-utils';
import type { ItemAsk } from '@archon/workflows/schemas/item-ask';
import type { SourceReceiptAcceptance } from '@archon/workflows/schemas/resource-start';
import { asksResultMetadata, readSubrunMetadata } from '@archon/workflows/schemas/run-metadata';
import type { AttentionAnswerWrite, IWorkflowStore } from '@archon/workflows/store';
import { CONFORMANCE_CODEBASE_ID } from '@archon/workflows/store-conformance';
import { openAskItems } from '@archon/workflows/queue-items-without-run';
import { readItem } from '@archon/workflows/item-read';
import { itemAnswerKindSchema, type ItemAnswer } from '@archon/workflows/item-answers';
import { attentionQueueSource } from '../operations/attention-queue';
import { answerAttentionItem, withdrawAttentionItem } from '../operations/attention-items';
import {
  ask,
  completeWithAsks,
  itemDeps,
  openRefs,
  operator,
  settledEvents,
  timedAsk,
  type Harness,
} from './item-asks.conformance';

const PROJECT_CWD = '/srv/conformance';

/** An asks-settled trigger file for `plan` that starts `build`, settling as `settled`. */
function asksSettledFile(sourceInstanceId: string, settled: string): Record<string, unknown> {
  return {
    version: 1,
    sourceInstanceId,
    binding: {
      bindingId: 'build',
      bindingRevision: null,
      hostId: 'factory-host',
      runAsUserId: 'factory-operator',
      resource: 'build',
      overlap: 'queue',
      launch: {
        cwd: PROJECT_CWD,
        workflowName: 'build',
        inputs: {},
        isolation: { kind: 'default' },
      },
    },
    on: {
      asksSettled: {
        workflowName: 'plan',
        settled,
        inputs: {
          decisions: { answers: true },
          issue: { input: 'issue' },
          progress: { result: '/summary' },
        },
      },
    },
  };
}

/**
 * The harness store with its ask closes wired to asks-settled bindings read from `files`,
 * as the store adapter wires them to `ARCHON_HOME/triggers`, with every binding launching
 * in the item's project. The caller removes `directory`.
 */
async function storeWithBindings(
  harness: Harness,
  files: Record<string, unknown>
): Promise<{ store: IWorkflowStore; directory: string }> {
  const directory = await mkdtemp(join(tmpdir(), 'archon-asks-settled-'));
  for (const [name, value] of Object.entries(files))
    await writeFile(
      join(directory, name),
      typeof value === 'string' ? value : JSON.stringify(value)
    );
  const [{ createAsksSettledStarts }, itemAsks] = await Promise.all([
    import('../workflows/asks-settled'),
    import('./item-asks'),
  ]);
  const prepare = createAsksSettledStarts({
    triggersDirectory: () => directory,
    getItem: id => harness.store.getItem(id),
    getItemAsk: id => harness.store.getItemAsk(id),
    // `plan` declares `issue`, as `completePlan` gives it.
    runInputsOf: async id => {
      const run = await harness.store.getWorkflowRun(id);
      const inputs = readSubrunMetadata(run?.metadata ?? {}).inputs ?? {};
      return { run: { workflow_name: 'plan' }, declaredInputs: ['issue'], inputs };
    },
    projectKeyOf: async () => {
      const [item] = (
        await harness.db.query<{ project_key: string }>(
          'SELECT project_key FROM remote_agent_items LIMIT 1'
        )
      ).rows;
      return item?.project_key ?? null;
    },
  });
  return {
    directory,
    store: {
      ...harness.store,
      answerItemAsk: async input => itemAsks.answerItemAsk(input, await prepare(input.askId)),
      withdrawItemAsk: async input => itemAsks.withdrawItemAsk(input, await prepare(input.askId)),
      expireItemAsks: async input => itemAsks.expireItemAsks(input, await prepare(input.askId)),
    },
  };
}

/**
 * Completes a run of `plan` on `issue-1` with `asks`, carrying the input and result every
 * binding built by `asksSettledFile` reads, so a receipt it writes is matched.
 */
async function completePlan(harness: Harness, asks: readonly ItemAsk[]): Promise<string> {
  const run = await harness.store.createWorkflowRun({
    workflow_name: 'plan',
    user_message: '',
    codebase_id: CONFORMANCE_CODEBASE_ID,
    item_key: 'issue-1',
    metadata: { inputs: { issue: 'Fix the login page' } },
  });
  await harness.store.claimPendingWorkflowRun(run.id);
  await harness.store.completeWorkflowRun(
    run.id,
    { duration_ms: 1 },
    asksResultMetadata({ summary: 'half planned' }),
    { asks }
  );
  return run.id;
}

/** The receipts a run's settlement wrote, with each one's outcome and started workflow. */
async function startsFor(harness: Harness, runId: string) {
  const receipts = await Promise.all(
    (await receiptsFor(harness, runId)).map(listed => harness.store.getStartReceipt(listed.id))
  );
  return receipts.map(receipt => ({
    sourceInstanceId: receipt?.sourceInstanceId,
    outcome: receipt?.outcome,
    display: receipt?.sourceActor?.display,
    workflows: receipt?.bindings.map(binding => binding.intent?.launch.workflowName),
  }));
}

async function receiptsFor(harness: Harness, runId: string) {
  const listed = await harness.store.listStartReceipts();
  return listed.filter(receipt => receipt.deliveryId === runId);
}

/** The item read of `issue-1`, as `runs --item --json` reads it. */
function readIssue(store: IWorkflowStore, projectKey: string) {
  const runs = { findLatestByCodebaseAndWorkingPath: async () => null, listActive: async () => [] };
  return readItem(attentionQueueSource(store, runs), projectKey, 'issue-1');
}

/** A run on the item, or below `parent_run_id`, paused at a question. */
async function waitingRun(
  harness: Harness,
  on: { item_key: string } | { parent_run_id: string }
): Promise<string> {
  const run = await harness.store.createWorkflowRun({
    workflow_name: 'host',
    user_message: '',
    codebase_id: CONFORMANCE_CODEBASE_ID,
    ...on,
  });
  await harness.store.claimPendingWorkflowRun(run.id);
  await harness.store.pauseWorkflowRunForWait(
    run.id,
    {
      owner: 'node',
      nodeId: 'ask',
      kind: 'attention',
      waitingSince: new Date().toISOString(),
      message: 'Which base?',
      pauseId: 'ask-1',
      form: 'select',
      options: [{ id: 'use-main' }, { id: 'use-dev' }],
    },
    { kind: 'started', stepName: 'ask' }
  );
  return run.id;
}

/** The answer to `waitingRun`'s question. */
function waitAnswer(decision: string): AttentionAnswerWrite {
  return {
    pauseId: 'ask-1',
    answer: { decision, text: '' },
    answeredVia: 'cli',
    answeredAt: new Date().toISOString(),
  };
}

export function describeSqlItemAskStartConformance(makeHarness: () => Promise<Harness>): void {
  test('the last answer of a set starts its asks-settled binding once, with every answer', async () => {
    const harness = await makeHarness();
    const { store, directory } = await storeWithBindings(harness, {
      'build-after-answers.json': asksSettledFile('build-after-answers', 'answered'),
    });
    try {
      const runId = await completePlan(harness, [ask('Keep the flag?'), ask('Rename it?')]);
      const deps = itemDeps(harness, store);
      const [one, two] = await openRefs(harness);
      const first = await answerAttentionItem(
        deps,
        one ?? '',
        { choose: ['keep'] },
        operator,
        'cli'
      );
      expect(first).toMatchObject({ kind: 'ask_answered', settled: false, startReceipts: [] });
      expect(await receiptsFor(harness, runId)).toEqual([]);

      const last = await answerAttentionItem(
        deps,
        two ?? '',
        { choose: ['drop'], text: 'Nobody reads it' },
        { kind: 'operator', declared: 'reviewer' },
        'api'
      );
      expect(last).toMatchObject({ kind: 'ask_answered', settled: true });
      // The same answer again changes nothing and starts nothing more.
      expect(
        await answerAttentionItem(
          deps,
          two ?? '',
          { choose: ['drop'], text: 'Nobody reads it' },
          { kind: 'operator', declared: 'reviewer' },
          'api'
        )
      ).toMatchObject({ kind: 'unchanged' });

      const receipts = await receiptsFor(harness, runId);
      expect(receipts).toHaveLength(1);
      // Nothing followed the commit here, as if the process died: the start waits as one
      // pending binding for its host's next drain.
      expect(
        (await harness.store.listPendingStartBindings({ hostId: 'factory-host' })).map(binding =>
          'receiptId' in binding ? binding.receiptId : binding.document
        )
      ).toEqual([receipts[0]?.id]);
      const receipt = await harness.store.getStartReceipt(receipts[0]?.id ?? '');
      expect(receipt).toMatchObject({
        sourceInstanceId: 'build-after-answers',
        outcome: 'matched',
        itemKey: 'issue-1',
        sourceActor: { source: 'archon-asks-settled', id: runId, display: 'answered' },
      });
      expect(receipt?.bindings).toHaveLength(1);
      // The binding's inputs, and nothing else: the answers, the run's result and its inputs.
      expect(Object.keys(receipt?.bindings[0]?.intent?.eventInputs ?? {}).sort()).toEqual([
        'decisions',
        'issue',
        'progress',
      ]);
      expect(receipt?.bindings[0]?.intent).toMatchObject({
        runAsUserId: 'factory-operator',
        launch: { workflowName: 'build' },
        eventInputs: {
          issue: 'Fix the login page',
          progress: 'half planned',
          decisions: [
            {
              question: 'Keep the flag?',
              closedAs: 'answered',
              answer: { decision: 'keep', text: '' },
              option: { id: 'keep', does: 'Keep the flag.' },
              by: { declared: 'maintainer' },
              via: 'cli',
            },
            {
              question: 'Rename it?',
              closedAs: 'answered',
              answer: { decision: 'drop', text: 'Nobody reads it' },
              option: { id: 'drop', does: 'Drop the flag.' },
              by: { declared: 'reviewer' },
              via: 'api',
            },
          ],
        },
      });
    } finally {
      await removeTempTree(directory);
      await harness.close();
    }
  });

  test("a rule on 'expired' starts once when every question expired, and not on a mixed set", async () => {
    const harness = await makeHarness();
    const { store, directory } = await storeWithBindings(harness, {
      'build-after-deadline.json': {
        ...asksSettledFile('build-after-deadline', 'answered'),
        on: {
          asksSettled: {
            workflowName: 'plan',
            settled: 'answered',
            option: 'expired',
            inputs: { decisions: { answers: true } },
          },
        },
      },
    });
    const expire = async (ref = '') => {
      const input = { askId: ref.slice('ask:'.length), now: new Date() };
      await store.expireItemAsks(input);
      await store.expireItemAsks(input);
    };
    try {
      const silent = await completePlan(harness, [timedAsk('A?', -1), timedAsk('B?', -1)]);
      await expire((await openRefs(harness))[0]);
      const [start, ...more] = await receiptsFor(harness, silent);
      expect(more).toEqual([]);
      const receipt = await harness.store.getStartReceipt(start?.id ?? '');
      expect(receipt?.bindings[0]?.intent?.eventInputs?.decisions).toMatchObject([
        { question: 'A?', option: { id: 'expired' }, via: 'engine' },
        { question: 'B?', option: { id: 'expired' }, via: 'engine' },
      ]);

      const mixed = await completePlan(harness, [timedAsk('A?', -1), timedAsk('B?', -1)]);
      const [first = '', second] = await openRefs(harness);
      const deps = itemDeps(harness, store);
      await answerAttentionItem(deps, first, { choose: ['keep'] }, operator, 'cli');
      await expire(second);
      expect(await settledEvents(harness, mixed)).toHaveLength(1);
      expect(await receiptsFor(harness, mixed)).toEqual([]);
    } finally {
      await removeTempTree(directory);
      await harness.close();
    }
  });

  test("a binding reading the item's answers gets every set settled on the item, oldest answer first, the closing one included", async () => {
    const harness = await makeHarness();
    const file = asksSettledFile('build-after-check', 'answered');
    const { store, directory } = await storeWithBindings(harness, {
      'build-after-check.json': {
        ...file,
        on: {
          asksSettled: {
            workflowName: 'check',
            settled: 'answered',
            inputs: { decisions: { answers: true }, decided: { item: 'answers' } },
          },
        },
      },
    });
    try {
      const deps = itemDeps(harness, store);
      // plan settles first: one withdrawn, then the ask it left first is answered, so the
      // list follows when each was closed, not the order they were left.
      await completeWithAsks(harness, [ask('Keep the flag?'), ask('Rename it?')]);
      const [keep, rename] = await openRefs(harness);
      await withdrawAttentionItem(deps, rename ?? '', operator, 'cli');
      // Close times are milliseconds; keep the two apart so the order is not a tie.
      await Bun.sleep(5);
      await answerAttentionItem(deps, keep ?? '', { choose: ['keep'] }, operator, 'cli');
      // A check set replaced before it settled, and an open ask from review, are left out.
      await completeWithAsks(harness, [ask('Replaced?')], { workflow: 'check' });
      await completeWithAsks(harness, [ask('Still open?')], { workflow: 'review' });
      const check = await completeWithAsks(harness, [ask('Ship it?')], { workflow: 'check' });
      const ship = (await openAskItems(harness.store)).find(
        item => 'message' in item && item.message === 'Ship it?'
      );
      await answerAttentionItem(
        deps,
        ship !== undefined && 'ref' in ship ? ship.ref : '',
        { choose: ['drop'] },
        operator,
        'cli'
      );

      const [listed] = await receiptsFor(harness, check);
      const receipt = await harness.store.getStartReceipt(listed?.id ?? '');
      expect(receipt?.outcome).toBe('matched');
      const inputs = receipt?.bindings[0]?.intent?.eventInputs;
      // The settled set is this settlement's only, without the asking workflow.
      expect(inputs?.decisions).toEqual([
        expect.not.objectContaining({ workflowName: expect.anything() }),
      ]);
      expect(inputs?.decisions).toMatchObject([{ question: 'Ship it?', closedAs: 'answered' }]);
      expect(inputs?.decided).toMatchObject([
        { question: 'Rename it?', closedAs: 'withdrawn', answer: null, workflowName: 'plan' },
        { question: 'Keep the flag?', closedAs: 'answered', workflowName: 'plan' },
        {
          question: 'Ship it?',
          closedAs: 'answered',
          answer: { decision: 'drop', text: '' },
          workflowName: 'check',
        },
      ]);
      expect(inputs?.decided).toHaveLength(3);
    } finally {
      await removeTempTree(directory);
      await harness.close();
    }
  });

  test("a binding reading the item's answers holds every decision the item read lists, in the same order", async () => {
    const harness = await makeHarness();
    const { store, directory } = await storeWithBindings(harness, {
      'build-after-plan.json': {
        ...asksSettledFile('build-after-plan', 'answered'),
        on: {
          asksSettled: {
            workflowName: 'plan',
            settled: 'answered',
            inputs: { decided: { item: 'answers' }, decisions: { answers: true } },
          },
        },
      },
      // Maps no item answers, so no decision on the item reaches it.
      'check-after-plan.json': {
        ...asksSettledFile('check-after-plan', 'answered'),
        on: {
          asksSettled: {
            workflowName: 'plan',
            settled: 'answered',
            inputs: { decisions: { answers: true } },
          },
        },
      },
    });
    try {
      const run = await completePlan(harness, [ask('Keep the flag?'), ask('Rename it?')]);
      const [keep, rename] = await openRefs(harness);
      const item = await harness.store.getItem(
        String((await harness.store.getWorkflowRun(run))?.item_id)
      );
      const act = { via: 'cli' as const, by: null, byProof: null, fromRun: null };
      const on = { projectKey: String(item?.projectKey), key: 'issue-1', ...act };
      const deps = itemDeps(harness, store);
      // Close and record times are milliseconds; keep acts apart unless a tie is meant.
      await Bun.sleep(5);
      // A wait answered in a run on the item, and one in a run below it.
      const host = await waitingRun(harness, { item_key: 'issue-1' });
      await harness.store.answerAttentionWait(host, waitAnswer('use-main'));
      await Bun.sleep(5);
      const child = await waitingRun(harness, { parent_run_id: host });
      await harness.store.answerAttentionWait(child, waitAnswer('use-dev'));
      await Bun.sleep(5);
      // No operation writes a gate decision any more; an older run still holds one.
      await harness.store.persistWorkflowEvent({
        workflow_run_id: host,
        event_type: 'approval_received',
        step_name: 'gate',
        data: { decision: 'approved', comment: 'Ship it.' },
      });
      await store.recordItemRuling({ ...on, text: 'Land only with a permission check.' });
      await Bun.sleep(5);
      await withdrawAttentionItem(deps, rename ?? '', operator, 'cli');
      // Recorded at the instant the ask was withdrawn: on a tie the ruling comes first.
      const { ruling: tied } = await store.recordItemRuling({
        ...on,
        text: 'Keep it behind a flag.',
      });
      await harness.db.query(
        `UPDATE remote_agent_item_rulings SET created_at =
           (SELECT closed_at FROM remote_agent_item_asks WHERE closed_as = 'withdrawn')
         WHERE id = $1`,
        [tied.id]
      );
      await Bun.sleep(5);
      const { ruling: lifted } = await store.recordItemRuling({ ...on, text: 'Skip the tests.' });
      await store.withdrawItemRuling({ rulingId: lifted.id, ...act });
      await Bun.sleep(5);
      // This close settles the set; the binding reads the item's answers in its transaction.
      await answerAttentionItem(deps, keep ?? '', { choose: ['keep'] }, operator, 'cli');

      const receipts = await Promise.all(
        (await receiptsFor(harness, run)).map(listed => harness.store.getStartReceipt(listed.id))
      );
      const inputsOf = (sourceInstanceId: string) => {
        const receipt = receipts.find(found => found?.sourceInstanceId === sourceInstanceId);
        expect(receipt?.outcome).toBe('matched');
        return receipt?.bindings[0]?.intent?.eventInputs;
      };
      const [before, tiedNow] = await store.listItemRulings(item?.id ?? '');
      expect(tiedNow).toMatchObject({ id: tied.id });
      const decided = inputsOf('build-after-plan')?.decided;
      const answerIn = (runId: string, decision: string) =>
        expect.objectContaining({ kind: 'attention', runId, answer: { decision, text: '' } });
      // Wait answers and rulings pass as the item read lists them, asks in the settled
      // set's shape, and the withdrawn ruling is left out.
      expect(decided).toEqual([
        answerIn(host, 'use-main'),
        answerIn(child, 'use-dev'),
        expect.objectContaining({ kind: 'gate', runId: host, decision: 'approved' }),
        before,
        tiedNow,
        expect.objectContaining({ question: 'Rename it?', closedAs: 'withdrawn' }),
        expect.objectContaining({ question: 'Keep the flag?', closedAs: 'answered' }),
      ]);
      // The settled set stays the set, and a binding that maps no item answers gets none.
      const settled = [
        expect.objectContaining({ question: 'Keep the flag?', closedAs: 'answered' }),
        expect.objectContaining({ question: 'Rename it?', closedAs: 'withdrawn' }),
      ];
      expect(inputsOf('build-after-plan')?.decisions).toEqual(settled);
      expect(inputsOf('check-after-plan')).toEqual({ decisions: settled });
      // Read outside a transaction, as a run's end reads it, the list is the same.
      const { readItemAnswers } = await import('../workflows/item-answers');
      expect(await readItemAnswers(harness.store, item?.id ?? '')).toEqual({
        entries: Array.isArray(decided) ? decided : [],
      });

      // The item read (`runs --item --json`) lists the same decisions in the same order. Each
      // kind says what a binding makes of it, so a new kind fails here until it is decided.
      const read = await readIssue(store, on.projectKey);
      const asBinding: {
        [Kind in ItemAnswer['kind']]: (answer: Extract<ItemAnswer, { kind: Kind }>) => unknown[];
      } = {
        attention: answer => [answer],
        gate: answer => [answer],
        ruling: answer => (answer.withdrawn === null ? [answer] : []),
        ask: answer => [{ question: answer.question, at: answer.at }],
        asks_settled: () => [],
      };
      const projected = (read?.answers ?? []).flatMap(answer =>
        (asBinding[answer.kind] as (entry: ItemAnswer) => unknown[])(answer)
      );
      expect(Object.keys(asBinding).sort()).toEqual([...itemAnswerKindSchema.options].sort());
      expect(projected).toEqual(
        (Array.isArray(decided) ? decided : []).map(entry =>
          typeof entry === 'object' && entry !== null && 'question' in entry && 'at' in entry
            ? { question: entry.question, at: entry.at }
            : entry
        )
      );
    } finally {
      await removeTempTree(directory);
      await harness.close();
    }
  });

  test("a wait answer and a ruling recorded in one second keep that order in the item read and the item's answers", async () => {
    const harness = await makeHarness();
    try {
      const first = await waitingRun(harness, { item_key: 'issue-1' });
      const run = await harness.store.getWorkflowRun(first);
      const item = await harness.store.getItem(String(run?.item_id));
      const act = { via: 'cli' as const, by: null, byProof: null, fromRun: null };
      const on = { projectKey: String(item?.projectKey), key: 'issue-1', ...act };
      // Each pair lands in one second, so a whole-second event time would misorder it.
      const inOneSecond = async (): Promise<void> => {
        while (Date.now() % 1000 >= 800) await Bun.sleep(5);
      };
      await inOneSecond();
      await harness.store.answerAttentionWait(first, waitAnswer('use-main'));
      await Bun.sleep(2);
      const { ruling: after } = await harness.store.recordItemRuling({ ...on, text: 'After.' });
      // The item is held by the first run: the second waits in a run below it.
      const second = await waitingRun(harness, { parent_run_id: first });
      await inOneSecond();
      const { ruling: before } = await harness.store.recordItemRuling({ ...on, text: 'Before.' });
      await Bun.sleep(2);
      await harness.store.answerAttentionWait(second, waitAnswer('use-dev'));

      // Wait answers by run id, rulings by ruling id; ask entries carry neither kind.
      const order = (entries: readonly unknown[]) =>
        entries.flatMap(entry => {
          const e = entry as { kind?: string; runId?: string; id?: string };
          return e.kind === 'attention' ? [e.runId] : e.kind === 'ruling' ? [e.id] : [];
        });
      const recorded = [first, after.id, before.id, second];
      const { readItemAnswers } = await import('../workflows/item-answers');
      const answers = await readItemAnswers(harness.store, item?.id ?? '');
      expect('entries' in answers ? order(answers.entries) : answers).toEqual(recorded);
      const read = await readIssue(harness.store, on.projectKey);
      expect(order(read?.answers ?? [])).toEqual(recorded);
    } finally {
      await harness.close();
    }
  });

  test("a wait answer this binary cannot read refuses a binding reading the item's answers; the item read still lists it", async () => {
    const harness = await makeHarness();
    const { store, directory } = await storeWithBindings(harness, {
      'build-after-plan.json': {
        ...asksSettledFile('build-after-plan', 'answered'),
        on: {
          asksSettled: {
            workflowName: 'plan',
            settled: 'answered',
            inputs: { decided: { item: 'answers' } },
          },
        },
      },
    });
    try {
      const run = await completePlan(harness, [ask('Keep the flag?')]);
      const host = await waitingRun(harness, { item_key: 'issue-1' });
      await harness.store.answerAttentionWait(host, waitAnswer('use-main'));
      await harness.db.query(
        `UPDATE remote_agent_workflow_events SET data = '{}'
          WHERE workflow_run_id = $1 AND event_type = 'wait_answered'`,
        [host]
      );
      const [ref] = await openRefs(harness);
      await answerAttentionItem(
        itemDeps(harness, store),
        ref ?? '',
        { choose: ['keep'] },
        operator,
        'cli'
      );
      const [listed] = await receiptsFor(harness, run);
      const receipt = await harness.store.getStartReceipt(listed?.id ?? '');
      expect(receipt?.outcome).toBe('unmatched');
      expect(receipt?.reason).toContain(`run '${host}'`);
      const item = await harness.store.getItem(
        String((await harness.store.getWorkflowRun(run))?.item_id)
      );
      const read = await readIssue(store, String(item?.projectKey));
      expect(read?.answers).toContainEqual(
        expect.objectContaining({ kind: 'attention', runId: host, answer: null })
      );
    } finally {
      await removeTempTree(directory);
      await harness.close();
    }
  });

  test("a ruling this binary cannot read refuses a binding reading the item's answers, not a partial list", async () => {
    const harness = await makeHarness();
    const { store, directory } = await storeWithBindings(harness, {
      'build-after-plan.json': {
        ...asksSettledFile('build-after-plan', 'answered'),
        on: {
          asksSettled: {
            workflowName: 'plan',
            settled: 'answered',
            inputs: { decided: { item: 'answers' } },
          },
        },
      },
    });
    try {
      const run = await completePlan(harness, [ask('Keep the flag?')]);
      const item = await harness.store.getItem(
        String((await harness.store.getWorkflowRun(run))?.item_id)
      );
      const { ruling } = await store.recordItemRuling({
        projectKey: String(item?.projectKey),
        key: 'issue-1',
        text: 'Land only with a permission check.',
        via: 'cli',
        by: null,
        byProof: null,
        fromRun: null,
      });
      // Empty text passes the table's check but not the ruling's schema.
      await harness.db.query("UPDATE remote_agent_item_rulings SET text = '' WHERE id = $1", [
        ruling.id,
      ]);
      const [ref] = await openRefs(harness);
      await answerAttentionItem(
        itemDeps(harness, store),
        ref ?? '',
        { choose: ['keep'] },
        operator,
        'cli'
      );
      const [listed] = await receiptsFor(harness, run);
      const receipt = await harness.store.getStartReceipt(listed?.id ?? '');
      expect(receipt?.outcome).toBe('unmatched');
      expect(receipt?.reason).toContain(`ruling '${ruling.id}'`);
    } finally {
      await removeTempTree(directory);
      await harness.close();
    }
  });

  test('a result with nulls reaches the binding as written, at any depth and whole', async () => {
    const harness = await makeHarness();
    const file = asksSettledFile('build-after-answers', 'answered');
    const { store, directory } = await storeWithBindings(harness, {
      'build-after-answers.json': {
        ...file,
        on: {
          asksSettled: {
            workflowName: 'plan',
            settled: 'answered',
            inputs: { choice: { result: '/choice' }, whole: { result: '' } },
          },
        },
      },
    });
    try {
      const result = { choice: null, nested: { value: null, kept: 1 } };
      const run = await harness.store.createWorkflowRun({
        workflow_name: 'plan',
        user_message: '',
        codebase_id: CONFORMANCE_CODEBASE_ID,
        item_key: 'issue-1',
      });
      await harness.store.claimPendingWorkflowRun(run.id);
      await harness.store.completeWorkflowRun(
        run.id,
        { duration_ms: 1 },
        asksResultMetadata(result),
        { asks: [ask('Keep the flag?')] }
      );
      const [ref] = await openRefs(harness);
      await answerAttentionItem(
        itemDeps(harness, store),
        ref ?? '',
        { choose: ['keep'] },
        operator,
        'cli'
      );
      const [listed] = await receiptsFor(harness, run.id);
      const receipt = await harness.store.getStartReceipt(listed?.id ?? '');
      expect(receipt?.outcome).toBe('matched');
      expect(receipt?.bindings[0]?.intent?.eventInputs).toEqual({ choice: null, whole: result });
    } finally {
      await removeTempTree(directory);
      await harness.close();
    }
  });

  test('a withdrawn set starts only a binding for withdrawn sets; a mixed set counts as answered', async () => {
    const harness = await makeHarness();
    const { store, directory } = await storeWithBindings(harness, {
      'after-answers.json': asksSettledFile('after-answers', 'answered'),
      'after-withdrawn.json': asksSettledFile('after-withdrawn', 'withdrawn'),
    });
    try {
      const deps = itemDeps(harness, store);
      const withdrawn = await completePlan(harness, [ask('A?'), ask('B?')]);
      for (const ref of await openRefs(harness))
        await withdrawAttentionItem(deps, ref, operator, 'cli');
      expect(await startsFor(harness, withdrawn)).toEqual([
        {
          sourceInstanceId: 'after-withdrawn',
          outcome: 'matched',
          display: 'withdrawn',
          workflows: ['build'],
        },
      ]);

      const mixed = await completePlan(harness, [ask('C?'), ask('D?')]);
      const [c, d] = await openRefs(harness);
      await withdrawAttentionItem(deps, c ?? '', operator, 'cli');
      await answerAttentionItem(deps, d ?? '', { choose: ['keep'] }, operator, 'cli');
      expect(await startsFor(harness, mixed)).toEqual([
        {
          sourceInstanceId: 'after-answers',
          outcome: 'matched',
          display: 'answered',
          workflows: ['build'],
        },
      ]);
    } finally {
      await removeTempTree(directory);
      await harness.close();
    }
  });

  test('a set replaced before it settles starts nothing', async () => {
    const harness = await makeHarness();
    const { store, directory } = await storeWithBindings(harness, {
      'build-after-answers.json': asksSettledFile('build-after-answers', 'any'),
    });
    try {
      const deps = itemDeps(harness, store);
      const first = await completePlan(harness, [ask('A?'), ask('B?')]);
      const [a, b] = await openRefs(harness);
      await answerAttentionItem(deps, a ?? '', { choose: ['keep'] }, operator, 'cli');
      const second = await completePlan(harness, [ask('C?')]);
      expect(
        await answerAttentionItem(deps, b ?? '', { choose: ['keep'] }, operator, 'cli')
      ).toEqual({ kind: 'none', closedAs: 'replaced' });
      expect(await withdrawAttentionItem(deps, b ?? '', operator, 'cli')).toMatchObject({
        kind: 'refused',
      });
      expect(await receiptsFor(harness, first)).toEqual([]);
      expect(await settledEvents(harness, first)).toEqual([]);
      // The set that replaced it still starts its binding when it settles.
      const [c] = await openRefs(harness);
      await answerAttentionItem(deps, c ?? '', { choose: ['keep'] }, operator, 'cli');
      expect(await startsFor(harness, second)).toMatchObject([{ outcome: 'matched' }]);
    } finally {
      await removeTempTree(directory);
      await harness.close();
    }
  });

  test('a trigger file that does not read, or reads an undeclared input, refuses no close: the set settles and the other binding starts', async () => {
    const harness = await makeHarness();
    const { store, directory } = await storeWithBindings(harness, {
      'build-after-answers.json': asksSettledFile('build-after-answers', 'answered'),
      'broken.json': '{ "on": ',
      'mistyped.json': JSON.stringify(asksSettledFile('mistyped', 'answered')).replace(
        '"input":"issue"',
        '"input":"isue"'
      ),
    });
    try {
      const deps = itemDeps(harness, store);
      const runId = await completePlan(harness, [ask('A?'), ask('B?')]);
      const [a, b] = await openRefs(harness);
      await answerAttentionItem(deps, a ?? '', { choose: ['keep'] }, operator, 'cli');
      expect(
        await answerAttentionItem(deps, b ?? '', { choose: ['keep'] }, operator, 'cli')
      ).toMatchObject({ kind: 'ask_answered', settled: true });
      expect(await openRefs(harness)).toEqual([]);
      const starts = await startsFor(harness, runId);
      expect(starts.map(start => [start.sourceInstanceId, start.outcome]).sort()).toEqual([
        ['build-after-answers', 'matched'],
        ['mistyped', 'unmatched'],
      ]);
    } finally {
      await removeTempTree(directory);
      await harness.close();
    }
  });

  test('a start that cannot be written rolls the settling close back with it', async () => {
    const harness = await makeHarness();
    try {
      const runId = await completeWithAsks(harness, [ask('A?'), ask('B?')]);
      const [a, b] = await openRefs(harness);
      const deps = itemDeps(harness);
      await answerAttentionItem(deps, a ?? '', { choose: ['keep'] }, operator, 'cli');
      // A receipt with no delivery id whose id already exists fails its insert.
      const taken: SourceReceiptAcceptance = {
        receipt: {
          id: randomUUID(),
          sourceInstanceId: 'taken',
          deliveryId: null,
          contentDigest: 'digest',
          receivedAt: new Date().toISOString(),
          occurredAt: null,
          sourceActor: null,
        },
        outcome: 'unmatched',
        reason: 'test',
        bindings: [],
      };
      await harness.store.acceptStartReceipt(taken);
      const itemAsks = await import('./item-asks');
      await expect(
        itemAsks.answerItemAsk(
          {
            askId: (b ?? '').slice('ask:'.length),
            answer: { decision: 'keep', text: '' },
            via: 'cli',
            by: null,
            byProof: null,
            fromRun: null,
          },
          () => ({ receipts: [taken], read: [], unread: [] })
        )
      ).rejects.toThrow(`Source receipt id '${taken.receipt.id}' already exists`);
      expect(await openRefs(harness)).toEqual([b ?? '']);
      expect(await settledEvents(harness, runId)).toEqual([]);
    } finally {
      await harness.close();
    }
  });
}
