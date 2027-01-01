/**
 * Conformance for waits on the SQL stores, run by the SQLite and PostgreSQL integration
 * tests: a completed run opens its waits in the write that completes it and a newer set
 * replaces the open one; a receipt whose binding wakes a wait starts the next stage on the
 * wait's item once, and only for the exact value the wait names; an open wait past its
 * deadline is in the attention queue until it closes.
 */
import { expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { removeTempTree } from '@archon/paths/test-utils';
import { listAttentionQueue } from '@archon/workflows/attention-queue';
import { readItem, readItemOfRun } from '@archon/workflows/item-read';
import type { ItemWait, ItemWaitAbout, ItemWaitSubject } from '@archon/workflows/schemas/item-wait';
import {
  asksCheckoutMetadata,
  type ResourceStartBindingIntent,
  type SourceReceiptAcceptance,
} from '@archon/workflows/schemas/resource-start';
import { runInputsMetadata } from '@archon/workflows/schemas/run-metadata';
import { CONFORMANCE_CODEBASE_ID } from '@archon/workflows/store-conformance';
import { answerAttentionItem, withdrawAttentionItem } from '../operations/attention-items';
import {
  loadTestSourceHost,
  unrecorded,
  writeEventFiles,
} from '../workflows/event-files.test-fixture';
import { createItemWaitObserver } from '../workflows/source-plugins';
import { wakeStart } from '../workflows/wake-start';
import {
  ask,
  completeWithAsks,
  itemDeps,
  openRefs,
  operator,
  type Harness,
} from './item-asks.conformance';
import { standingAndStops } from './item-stops.conformance';
import { replyChunk, retentionPass } from './run-event-retention.conformance';

// The waiting workflows here are not on disk; the input check is the production store's.
// `checked` records which bindings it was asked about.
const checked: string[] = [];
const wakes = {
  start: wakeStart,
  inputProblems: async ({ bindingId }: { bindingId: string }) => {
    checked.push(bindingId);
    return [];
  },
};

export const HEAD = 'a'.repeat(40);
const OLD = 'b'.repeat(40);

/** A wait as a test names it: it counts from no commit unless it says so. */
type LeftWait = Omit<ItemWait, 'since_commit'> & Partial<Pick<ItemWait, 'since_commit'>>;

export function checks(about: ItemWaitAbout, within_minutes = 60): ItemWait {
  return { event: 'checks', about, subject: null, since_commit: null, within_minutes };
}

/** Complete a run of `workflow` on `item` that leaves `waits`. */
export async function completeWithWaits(
  harness: Harness,
  waits: readonly LeftWait[] | undefined,
  options: { item?: string; workflow?: string } = {}
): Promise<string> {
  const run = await harness.store.createWorkflowRun({
    workflow_name: options.workflow ?? 'host',
    user_message: '',
    codebase_id: CONFORMANCE_CODEBASE_ID,
    item_key: options.item ?? 'pr-7',
  });
  await harness.store.claimPendingWorkflowRun(run.id);
  await harness.store.completeWorkflowRun(
    run.id,
    { duration_ms: 1 },
    undefined,
    waits && { waits: waits.map(wait => ({ since_commit: null, ...wait })) }
  );
  return run.id;
}

export async function projectKey(harness: Harness): Promise<string> {
  const [row] = (
    await harness.db.query<{ project_key: string }>(
      'SELECT project_key FROM remote_agent_items LIMIT 1'
    )
  ).rows;
  if (row === undefined) throw new Error('No item was created');
  return row.project_key;
}

/** A source plugin's receipt for a check at `about`, whose one binding wakes `checks`. */
export function wakeReceipt(
  about: ItemWaitAbout,
  options: {
    deliveryId?: string;
    workflow?: string;
    bindingId?: string;
    wait?: string;
    item?: string;
    subject?: ItemWaitSubject;
    observedItem?: string;
    repo?: { host: string; path: string };
    cwd?: string;
  } = {}
): SourceReceiptAcceptance {
  const binding: ResourceStartBindingIntent = {
    bindingId: options.bindingId ?? 'next-stage',
    bindingRevision: 'rev-1',
    hostId: 'factory-host',
    runAsUserId: 'factory-operator',
    resource: 'review',
    overlap: 'queue',
    launch: {
      cwd: options.cwd ?? '/srv/conformance',
      workflowName: 'review',
      inputs: {},
      isolation: { kind: 'default' },
    },
    eventInputs: { revision: about },
    ...(options.item === undefined ? {} : { itemKey: options.item }),
    wake: {
      workflowName: options.workflow ?? 'host',
      wait: options.wait ?? 'checks',
      about,
      ...(options.subject === undefined ? {} : { subject: options.subject }),
      ...(options.repo === undefined ? {} : { repo: options.repo }),
      ...(options.observedItem === undefined ? {} : { observedItemKey: options.observedItem }),
      input: 'waited',
    },
  };
  return {
    receipt: {
      id: randomUUID(),
      sourceInstanceId: 'github',
      deliveryId: options.deliveryId ?? randomUUID(),
      contentDigest: `digest-${options.deliveryId ?? JSON.stringify(about)}`,
      receivedAt: new Date().toISOString(),
      occurredAt: null,
      sourceActor: null,
    },
    outcome: 'matched',
    bindings: [binding],
  };
}

/** The project a start's folder is in, as the receipt writes read it. */
const projectAt = (key: string | null) =>
  key === null ? null : { id: CONFORMANCE_CODEBASE_ID, key };

async function acceptStartReceiptFor(receipt: SourceReceiptAcceptance, project: string | null) {
  const { acceptStartReceipt } = await import('./start-receipt-writes');
  return acceptStartReceipt(receipt, async () => projectAt(project));
}

export async function accept(
  receipt: SourceReceiptAcceptance,
  project: string | null
): Promise<string> {
  const { acceptStartReceipt } = await import('./start-receipt-writes');
  return (await acceptStartReceipt(receipt, async () => projectAt(project), wakes)).receiptId;
}

/**
 * The host stage a run-ended binding started on pr-7 with the item, the base and the
 * builder's checkout, as its completion records them, ending with a `checks` wait at HEAD.
 */
async function completeWaitingHost(harness: Harness, worktree: string): Promise<string> {
  const run = await harness.store.createWorkflowRun({
    workflow_name: 'host',
    user_message: '',
    codebase_id: CONFORMANCE_CODEBASE_ID,
    item_key: 'pr-7',
    metadata: runInputsMetadata({ item: 'pr-7', land_on: 'dev' }),
  });
  await harness.store.claimPendingWorkflowRun(run.id);
  await harness.store.completeWorkflowRun(
    run.id,
    { duration_ms: 1 },
    asksCheckoutMetadata({
      handoff: { runId: 'builder-run', branch: 'archon/pr-7', commit: HEAD },
      worktree,
    }),
    { waits: [checks(HEAD)] }
  );
  return run.id;
}

/** A wake of `host` that carries its inputs, the item's answers and its checkout. */
function carryingWake(): SourceReceiptAcceptance {
  const receipt = wakeReceipt(HEAD);
  const [binding] = receipt.bindings;
  if (receipt.outcome !== 'matched' || binding?.wake === undefined)
    throw new Error('wakeReceipt makes one wake binding');
  return {
    ...receipt,
    bindings: [
      {
        ...binding,
        launch: { ...binding.launch, workflowName: 'host' },
        wake: {
          ...binding.wake,
          inputs: {
            item: { input: 'item' },
            land_on: { input: 'land_on' },
            answers: { item: 'answers' },
          },
          checkout: 'waiting-run',
        },
      },
    ],
  };
}

export async function readReceipt(harness: Harness, id: string) {
  const receipt = await harness.store.getStartReceipt(id);
  if (receipt === null) throw new Error(`Receipt ${id} was not recorded`);
  return {
    outcome: receipt.outcome,
    reason: receipt.reason,
    bindings: receipt.bindings.map(binding => ({
      status: binding.status,
      error: binding.error,
      itemKey: binding.intent?.itemKey ?? null,
      waited: binding.intent?.eventInputs?.waited ?? null,
    })),
  };
}

export function describeSqlItemWaitConformance(makeHarness: () => Promise<Harness>): void {
  test('a completed run opens its waits; a later one of its workflow replaces them', async () => {
    const harness = await makeHarness();
    try {
      const first = await completeWithWaits(harness, [checks(OLD)]);
      // A run of another workflow, or of one that declares no waits, touches nothing.
      await completeWithWaits(harness, [checks(OLD)], { workflow: 'other' });
      await completeWithWaits(harness, undefined);
      // Two sets opened in one millisecond have no order between them.
      const opened = await harness.store.listOpenItemWaits();
      expect(opened.map(wait => [wait.workflowName, wait.runId === first]).sort()).toEqual([
        ['host', true],
        ['other', false],
      ]);
      const second = await completeWithWaits(harness, [checks(HEAD)]);
      const open = await harness.store.listOpenItemWaits();
      expect(open.filter(wait => wait.workflowName === 'host')).toMatchObject([
        { runId: second, event: 'checks', about: HEAD, closed: null },
      ]);
      const [wait] = open.filter(candidate => candidate.runId === second);
      expect(Date.parse(wait?.deadlineAt ?? '') - Date.parse(wait?.openedAt ?? '')).toBe(
        60 * 60_000
      );
      // A completion that leaves none still replaces the open set.
      await completeWithWaits(harness, []);
      expect(
        (await harness.store.listOpenItemWaits()).filter(wait => wait.workflowName === 'host')
      ).toEqual([]);
    } finally {
      await harness.close();
    }
  });

  test('run-file retention keeps the files of a run whose waits are open, and a retired run still reads on its item', async () => {
    const harness = await makeHarness();
    try {
      const waiting = await completeWithWaits(harness, [checks(HEAD)]);
      // An ended run with a result on its item, which retirement must keep.
      const doneRun = await harness.store.createWorkflowRun({
        workflow_name: 'other',
        user_message: '',
        codebase_id: CONFORMANCE_CODEBASE_ID,
        item_key: 'pr-8',
      });
      await harness.store.claimPendingWorkflowRun(doneRun.id);
      await harness.store.completeWorkflowRun(doneRun.id, { duration_ms: 1 }, undefined, {
        outcome: { kind: 'enum', value: 'planned' },
      });
      const done = doneRun.id;
      for (const id of [waiting, done]) await harness.store.createWorkflowEvent(replyChunk(id));
      const old = new Date(Date.now() - 10 * 86_400_000);
      for (const id of [waiting, done])
        await harness.backdate(id, {
          started_at: old,
          active_phase_started_at: old,
          completed_at: old,
        });
      expect(await harness.store.listRunFilesRetention(1)).toEqual({
        eligible: [expect.objectContaining({ id: done })],
        kept: [{ run: expect.objectContaining({ id: waiting }), reason: 'open_asks_or_waits' }],
      });
      expect((await harness.store.retireRunFiles([waiting, done], 1)).runIds).toEqual([done]);
      // Event retention keeps every event of the run whose waits are open.
      const providerEvents = async (id: string) =>
        (await harness.store.listWorkflowEvents(id)).filter(
          event => event.event_type === 'provider_event'
        );
      expect(await harness.store.countRunEventsPastRetention(1)).toEqual({
        kind: 'events',
        events: 1,
      });
      expect(await retentionPass(harness.store, 1)).toContain(1);
      expect(await providerEvents(done)).toEqual([]);
      expect(await providerEvents(waiting)).toHaveLength(1);
      const item = await harness.store.getItemRuns(await projectKey(harness), 'pr-8');
      expect(item?.runs).toEqual([
        expect.objectContaining({
          id: done,
          status: 'completed',
          completed_outcome: 'planned',
          files_retired_at: expect.any(Date),
        }),
      ]);
    } finally {
      await harness.close();
    }
  });

  test('an event for the waited revision starts the next stage on the item once', async () => {
    const harness = await makeHarness();
    try {
      const waiting = await completeWithWaits(harness, [
        checks(HEAD),
        { ...checks(HEAD), event: 'review' },
      ]);
      // The waiting run has ended: nothing holds a session, a checkout or a slot.
      expect((await harness.store.getWorkflowRun(waiting))?.status).toBe('completed');
      const project = await projectKey(harness);
      checked.length = 0;
      const delivery = wakeReceipt(HEAD, { deliveryId: 'delivery-1' });
      const id = await accept(delivery, project);
      expect(await readReceipt(harness, id)).toEqual({
        outcome: 'matched',
        reason: null,
        bindings: [
          {
            status: 'pending',
            error: null,
            itemKey: 'pr-7',
            waited: {
              event: 'checks',
              about: HEAD,
              subject: null,
              workflow: 'host',
              runId: waiting,
              waitingSince: expect.any(String),
              deadline: expect.any(String),
            },
          },
        ],
      });
      // A wake that maps event fields only keeps them, takes no checkout, and is not
      // checked against any workflow's inputs.
      expect(checked).toEqual([]);
      const [started] = (await harness.store.getStartReceipt(id))?.bindings ?? [];
      expect(started?.intent?.eventInputs?.revision).toBe(HEAD);
      expect(started?.intent?.checkoutFrom).toBeUndefined();
      // The set closed whole: its other wait is no longer open either.
      expect(await harness.store.listOpenItemWaits()).toEqual([]);

      // The same delivery again is a replay of the first receipt.
      const { acceptStartReceipt } = await import('./start-receipt-writes');
      expect(
        await acceptStartReceipt(
          { ...delivery, receipt: { ...delivery.receipt, id: randomUUID() } },
          async () => projectAt(project)
        )
      ).toEqual({ receiptId: id, replay: true });
      // Another delivery for the same wait finds the set met and starts nothing.
      const again = await accept(wakeReceipt(HEAD, { deliveryId: 'delivery-2' }), project);
      expect(await readReceipt(harness, again)).toEqual({
        outcome: 'unmatched',
        reason: `no open wait 'checks' about '${HEAD}' from 'host'`,
        bindings: [
          {
            status: 'unmatched',
            error: `no open wait 'checks' about '${HEAD}' from 'host'`,
            itemKey: null,
            waited: null,
          },
        ],
      });
    } finally {
      await harness.close();
    }
  });

  test('an observed check wakes its wait once, however often the same state is observed', async () => {
    const harness = await makeHarness();
    const root = await mkdtemp(join(tmpdir(), 'archon-observed-wake-'));
    try {
      const remote = 'https://github.com/acme/widgets.git';
      await harness.db.query(
        'UPDATE remote_agent_codebases SET repository_url = $1 WHERE id = $2',
        [remote, CONFORMANCE_CODEBASE_ID]
      );
      const waiting = await completeWithWaits(harness, [checks(HEAD)]);
      const project = await projectKey(harness);
      // A source that, like the GitHub plugin, makes one delivery per observed check state.
      const modulePath = join(root, 'source.ts');
      const directory = join(root, 'events');
      await writeFile(
        modulePath,
        `export default ({ config }) => ({
  receive: async () => ({ status: 'rejected', reason: 'unauthenticated' }),
  observe: async ({ waits, forge }) => {
    for (const wait of waits) await forge.commitChecks({ remote: wait.remote, revision: wait.about });
    return { acceptances: [{ ...config, receipt: { ...config.receipt, id: crypto.randomUUID() } }], unserved: [], failed: [] };
  },
});\n`
      );
      await writeEventFiles(
        [
          {
            sourceInstanceId: 'github',
            module: modulePath,
            // As the plugin makes it: one binding, for the wait's item.
            config: wakeReceipt(HEAD, {
              deliveryId: 'observe:check:77:completed:success:next-stage:pr-7',
              observedItem: 'pr-7',
            }),
            observe: { everySeconds: 15 },
          },
        ],
        directory
      );
      const sources = await loadTestSourceHost(directory, {
        acceptReceipt: input => acceptStartReceiptFor(input, project),
        isKnownUser: async () => true,
        hasDeliveryReceipt: (source, delivery) =>
          harness.store.hasStartReceiptForDelivery(source, delivery),
        getReceipt: id => harness.store.getStartReceipt(id),
        bells: { ring: async () => undefined, recent: async () => [] },
      });
      const reads: string[] = [];
      const unread = async (): Promise<never> => {
        throw new Error('Only the commit is read for a check wait');
      };
      const observer = createItemWaitObserver({
        record: unrecorded,
        sources,
        store: harness.store,
        forge: {
          commitChecks: async request => {
            reads.push(`${request.remote}@${request.revision}`);
            return {} as never;
          },
          branchChecks: unread,
          prReviews: unread,
          prChecks: unread,
          issuesWithLabel: unread,
          labelAdded: unread,
          issuesOpened: unread,
        },
      });
      const at = (seconds: number) => new Date(Date.parse('2026-01-01T00:00:00Z') + seconds * 1000);

      const [first] = await observer.pass(at(0));
      expect(reads).toEqual([`${remote}@${HEAD}`]);
      expect(first?.receipts).toHaveLength(1);
      expect(await readReceipt(harness, first?.receipts[0] ?? '')).toMatchObject({
        outcome: 'matched',
        bindings: [{ status: 'pending', itemKey: 'pr-7', waited: { runId: waiting } }],
      });
      expect(await harness.store.listOpenItemWaits()).toEqual([]);

      // The woken stage ends waiting at the same commit; the check it was woken by is the
      // same delivery when observed again, a replay, and does not wake it twice.
      await completeWithWaits(harness, [checks(HEAD)]);
      const [again] = await observer.pass(at(15));
      expect(again).toMatchObject({ waits: 1, reads: 1, receipts: [] });
      expect(await harness.store.listOpenItemWaits()).toHaveLength(1);
    } finally {
      await removeTempTree(root);
      await harness.close();
    }
  });

  test("a fork clone's wait is observed at the upstream its bindings pin, and woken from there", async () => {
    const harness = await makeHarness();
    const root = await mkdtemp(join(tmpdir(), 'archon-observed-fork-'));
    try {
      // The project is registered from the fork; its checkout also has the upstream remote.
      const checkout = join(root, 'checkout');
      const fork = 'https://github.com/fork/widgets';
      const upstream = 'https://github.com/acme/widgets';
      execFileSync('git', ['init', '-q', checkout]);
      execFileSync('git', ['-C', checkout, 'remote', 'add', 'origin', fork]);
      execFileSync('git', ['-C', checkout, 'remote', 'add', 'upstream', upstream]);
      await harness.db.query(
        'UPDATE remote_agent_codebases SET repository_url = $1, default_cwd = $2 WHERE id = $3',
        [fork, checkout, CONFORMANCE_CODEBASE_ID]
      );
      const waiting = await completeWithWaits(harness, [checks(HEAD)]);
      const project = await projectKey(harness);
      // A source that, like the GitHub plugin with a selector pinning upstream, reads the
      // pull request's checks there and wakes the wait with an event of upstream.
      const modulePath = join(root, 'source.ts');
      const directory = join(root, 'events');
      await writeFile(
        modulePath,
        `export default ({ config }) => ({
  receive: async () => ({ status: 'rejected', reason: 'unauthenticated' }),
  observe: async ({ waits, forge, pinnedRead }) => {
    for (const wait of waits) {
      const { remote } = await pinnedRead({ wait, ...config.pinned });
      await forge.prChecks({ remote, number: 7, revision: wait.about });
    }
    const { acceptance } = config;
    return { acceptances: [{ ...acceptance, receipt: { ...acceptance.receipt, id: crypto.randomUUID() } }], unserved: [], failed: [] };
  },
});\n`
      );
      await writeEventFiles(
        [
          {
            sourceInstanceId: 'github',
            module: modulePath,
            config: {
              pinned: { repo: { host: 'github.com', path: 'acme/widgets' }, cwd: checkout },
              acceptance: wakeReceipt(HEAD, {
                deliveryId: 'observe:checks-settled:acme/widgets:7:next-stage:pr-7',
                observedItem: 'pr-7',
                repo: { host: 'github.com', path: 'acme/widgets' },
                cwd: checkout,
              }),
            },
            observe: { everySeconds: 15 },
          },
        ],
        directory
      );
      const sources = await loadTestSourceHost(directory, {
        acceptReceipt: input => acceptStartReceiptFor(input, project),
        isKnownUser: async () => true,
        hasDeliveryReceipt: (source, delivery) =>
          harness.store.hasStartReceiptForDelivery(source, delivery),
        getReceipt: id => harness.store.getStartReceipt(id),
        bells: { ring: async () => undefined, recent: async () => [] },
      });
      const reads: string[] = [];
      const unread = async (): Promise<never> => {
        throw new Error("Only the pull request's checks are read");
      };
      const observer = createItemWaitObserver({
        record: unrecorded,
        sources,
        store: harness.store,
        forge: {
          commitChecks: unread,
          branchChecks: unread,
          prReviews: unread,
          prChecks: async request => {
            reads.push(`${request.remote}#${String(request.number)}@${request.revision}`);
            return {} as never;
          },
          issuesWithLabel: unread,
          labelAdded: unread,
          issuesOpened: unread,
        },
      });

      const [report] = await observer.pass(new Date());
      expect(report?.error).toBeUndefined();
      expect(reads).toEqual([`${upstream}#7@${HEAD}`]);
      expect(await readReceipt(harness, report?.receipts[0] ?? '')).toMatchObject({
        outcome: 'matched',
        bindings: [{ status: 'pending', itemKey: 'pr-7', waited: { runId: waiting } }],
      });
      expect(await harness.store.listOpenItemWaits()).toEqual([]);
    } finally {
      await removeTempTree(root);
      await harness.close();
    }
  });

  test("a wake starts the waiting run's stage again with its inputs, the item's answers and its checkout", async () => {
    const harness = await makeHarness();
    const worktree = await mkdtemp(join(tmpdir(), 'archon-waiting-worktree-'));
    try {
      await completeWithAsks(harness, [ask('Keep the flag?')], { item: 'pr-7' });
      const [ref] = await openRefs(harness);
      await answerAttentionItem(
        itemDeps(harness),
        ref ?? '',
        { choose: ['keep'] },
        operator,
        'cli'
      );
      const waiting = await completeWaitingHost(harness, worktree);
      // A later run of another workflow on the item is not the run that left the wait.
      const later = await harness.store.createWorkflowRun({
        workflow_name: 'build',
        user_message: '',
        codebase_id: CONFORMANCE_CODEBASE_ID,
        item_key: 'pr-7',
        metadata: runInputsMetadata({ item: 'pr-99', land_on: 'main' }),
      });
      await harness.store.claimPendingWorkflowRun(later.id);
      await harness.store.completeWorkflowRun(later.id, { duration_ms: 1 }, undefined);

      const id = await accept(carryingWake(), await projectKey(harness));
      const receipt = await harness.store.getStartReceipt(id);
      const intent = receipt?.bindings[0]?.intent;
      expect(receipt?.outcome).toBe('matched');
      expect(intent?.itemKey).toBe('pr-7');
      expect(intent?.eventInputs).toMatchObject({
        item: 'pr-7',
        land_on: 'dev',
        answers: [{ question: 'Keep the flag?', closedAs: 'answered', workflowName: 'plan' }],
        waited: { runId: waiting },
      });
      expect(intent?.checkoutFrom).toEqual({
        runId: 'builder-run',
        branch: 'archon/pr-7',
        commit: HEAD,
      });
      expect(await harness.store.listOpenItemWaits()).toEqual([]);
    } finally {
      await removeTempTree(worktree);
      await harness.close();
    }
  });

  test('a wake whose checkout is gone records its refusal on the waiting run, which stops the item once the wait closes', async () => {
    const harness = await makeHarness();
    const worktree = await mkdtemp(join(tmpdir(), 'archon-waiting-worktree-'));
    try {
      const waiting = await completeWaitingHost(harness, worktree);
      await rm(worktree, { recursive: true });
      const id = await accept(carryingWake(), await projectKey(harness));
      const receipt = await harness.store.getStartReceipt(id);
      expect(receipt?.outcome).toBe('unmatched');
      const { refusal } = receipt?.bindings[0] ?? {};
      expect(refusal).toMatchObject({ reason: 'checkout_refused', route: { kind: 'wake' } });
      expect(receipt?.bindings[0]?.startId).toBeString();
      expect(refusal?.problem).toContain(`the worktree at '${worktree}'`);
      expect((await harness.store.listOpenItemWaits()).map(wait => wait.runId)).toEqual([waiting]);
      expect(await standingAndStops(harness, waiting)).toEqual({ state: 'waiting', stops: [] });
      const { runs = [] } = (await readItemOfRun(itemDeps(harness).queue, waiting)) ?? {};
      expect(runs.find(run => run.id === waiting)?.stopRecord?.refused).toMatchObject([
        {
          ...refusal,
          retryable: false,
          receiptId: id,
          startId: receipt?.bindings[0]?.startId,
        },
      ]);
      await harness.store.withdrawItemWaits(waiting);
      expect((await standingAndStops(harness, waiting)).stops).toMatchObject([{ runId: waiting }]);
    } finally {
      await removeTempTree(worktree);
      await harness.close();
    }
  });

  test('an event about a revision the item has moved past starts nothing', async () => {
    const harness = await makeHarness();
    try {
      // The item first waited at OLD, then a later run of its workflow at HEAD.
      await completeWithWaits(harness, [checks(OLD)]);
      await completeWithWaits(harness, [checks(HEAD)]);
      const project = await projectKey(harness);
      // However the source marked it, a delivery about OLD is compared with what is open.
      const id = await accept(wakeReceipt(OLD), project);
      expect(await readReceipt(harness, id)).toMatchObject({
        outcome: 'unmatched',
        reason: `no open wait 'checks' about '${OLD}' from 'host'`,
      });
      expect((await harness.store.listOpenItemWaits()).map(wait => wait.about)).toEqual([HEAD]);
    } finally {
      await harness.close();
    }
  });

  test('a wake in another project, or for another workflow, matches nothing', async () => {
    const harness = await makeHarness();
    try {
      await completeWithWaits(harness, [checks(HEAD)]);
      const project = await projectKey(harness);
      const elsewhere = await accept(wakeReceipt(HEAD), 'someone/else');
      expect((await readReceipt(harness, elsewhere)).outcome).toBe('unmatched');
      const unregistered = await accept(wakeReceipt(HEAD), null);
      // Rejected, it keeps the binding's template to name its workflow; no event input is kept.
      const [rejected] = (await harness.store.getStartReceipt(unregistered))?.bindings ?? [];
      expect(rejected?.intent?.eventInputs).toBeUndefined();
      expect(rejected?.intent?.launch).toEqual(wakeReceipt(HEAD).bindings[0]?.launch);
      const other = await accept(wakeReceipt(HEAD, { workflow: 'build' }), project);
      expect((await readReceipt(harness, other)).outcome).toBe('unmatched');
      expect(await harness.store.listOpenItemWaits()).toHaveLength(1);
    } finally {
      await harness.close();
    }
  });

  test('a wake that matches waits on two items starts nothing and names both', async () => {
    const harness = await makeHarness();
    try {
      await completeWithWaits(harness, [checks(HEAD)], { item: 'pr-7' });
      await completeWithWaits(harness, [checks(HEAD)], { item: 'issue-3' });
      const id = await accept(wakeReceipt(HEAD), await projectKey(harness));
      const read = await readReceipt(harness, id);
      expect(read).toMatchObject({ outcome: 'unmatched', bindings: [{ status: 'rejected' }] });
      expect(read.reason).toContain('pr-7');
      expect(read.reason).toContain('issue-3');
      expect(await harness.store.listOpenItemWaits()).toHaveLength(2);
    } finally {
      await harness.close();
    }
  });

  test('a wait about a branch meets only a wake about that branch, and text meets only text', async () => {
    const harness = await makeHarness();
    try {
      const wait = { ...checks({ branch: 'dev' }), since_commit: OLD };
      const onBranch = await completeWithWaits(harness, [wait]);
      const onText = await completeWithWaits(harness, [checks('dev')], { item: 'issue-3' });
      const open = await harness.store.listOpenItemWaits();
      const abouts = open.map(({ about, sinceCommit }) => [about, sinceCommit]);
      // Waits opened in the same instant list in run-id order, so compare without order.
      expect(abouts).toHaveLength(2);
      expect(abouts).toEqual(
        expect.arrayContaining([
          [{ branch: 'dev' }, OLD],
          ['dev', null],
        ])
      );
      const project = await projectKey(harness);
      // A binary that predates `about_kind` matches `about` as text, which a wake can equal
      // whatever is stored there. Its match, as it shipped (1ea603af1 `resolveWake` and
      // `waitScope`), with each scope it builds, never selects the branch wait.
      const [stored] = (
        await harness.db.query<{ about: string }>(
          "SELECT about FROM remote_agent_item_waits WHERE about_kind = 'branch'"
        )
      ).rows;
      expect(stored?.about).toBe('dev');
      const shippedScopes: [string, (string | number)[]][] = [
        // A wake that names no subject, observed for the wait's item.
        [' AND w.subject_kind IS NULL AND i.key = $5', ['pr-7']],
        // A wake on a pull request's event whose binding maps the item (`pr.base.branch`).
        [
          ' AND (w.subject_kind IS NULL OR (w.subject_kind = $5 AND w.subject_number = $6)) AND i.key = $7',
          ['pr', 7, 'pr-7'],
        ],
        // The same with no mapped item.
        [' AND w.subject_kind = $5 AND w.subject_number = $6', ['pr', 7]],
      ];
      for (const [scope, params] of shippedScopes) {
        const shipped = await harness.db.query(
          `SELECT w.run_id FROM remote_agent_item_waits w
           JOIN remote_agent_items i ON i.id = w.item_id
           WHERE i.project_key = $1 AND w.workflow_name = $2 AND w.event = $3 AND w.about = $4
             AND w.closed_as IS NULL${scope}`,
          [project, 'host', 'checks', stored?.about, ...params]
        );
        expect(shipped.rows).not.toContainEqual({ run_id: onBranch });
      }
      // Each wake finds one wait, not both: the form is part of what is compared.
      const text = await accept(wakeReceipt('dev', { deliveryId: 'text-dev' }), project);
      expect(await readReceipt(harness, text)).toMatchObject({
        outcome: 'matched',
        bindings: [{ itemKey: 'issue-3', waited: { about: 'dev', runId: onText } }],
      });
      const branch = await accept(wakeReceipt({ branch: 'dev' }, { deliveryId: 'dev' }), project);
      expect(await readReceipt(harness, branch)).toMatchObject({
        outcome: 'matched',
        bindings: [{ itemKey: 'pr-7', waited: { about: { branch: 'dev' }, runId: onBranch } }],
      });
      const again = await accept(wakeReceipt({ branch: 'dev' }, { deliveryId: 'dev-2' }), project);
      expect((await readReceipt(harness, again)).reason).toBe(
        "no open wait 'checks' about 'branch dev' from 'host'"
      );
    } finally {
      await harness.close();
    }
  });

  test('a wake meets only a wait of the event it names', async () => {
    const harness = await makeHarness();
    try {
      await completeWithWaits(harness, [checks(HEAD)]);
      const id = await accept(wakeReceipt(HEAD, { wait: 'review' }), await projectKey(harness));
      expect((await readReceipt(harness, id)).outcome).toBe('unmatched');
      expect((await harness.store.listOpenItemWaits()).map(wait => wait.event)).toEqual(['checks']);
    } finally {
      await harness.close();
    }
  });

  test('an event that names its item wakes only that item, even when another waits at the commit', async () => {
    const harness = await makeHarness();
    try {
      const review = { event: 'review', about: HEAD, subject: null, within_minutes: 60 };
      await completeWithWaits(harness, [review], { item: 'pr-7' });
      const project = await projectKey(harness);
      // A review of pr-8 at the same commit: pr-7's wait is not about it.
      const elsewhere = await accept(wakeReceipt(HEAD, { wait: 'review', item: 'pr-8' }), project);
      expect((await readReceipt(harness, elsewhere)).outcome).toBe('unmatched');
      expect(await harness.store.listOpenItemWaits()).toHaveLength(1);
      // With pr-8 waiting too, each item's review wakes its own item.
      await completeWithWaits(harness, [review], { item: 'pr-8' });
      for (const item of ['pr-8', 'pr-7']) {
        // The plugin hands on the review's pull request with the mapped item.
        const subject = { kind: 'pr', number: Number(item.slice('pr-'.length)) } as const;
        const id = await accept(wakeReceipt(HEAD, { wait: 'review', item, subject }), project);
        expect(await readReceipt(harness, id)).toMatchObject({
          outcome: 'matched',
          bindings: [{ itemKey: item }],
        });
      }
      expect(await harness.store.listOpenItemWaits()).toEqual([]);
    } finally {
      await harness.close();
    }
  });

  test('a review on the pull request a wait names wakes the issue the wait is on, and no other pull request does', async () => {
    const harness = await makeHarness();
    try {
      const pr34 = { kind: 'pr', number: 34 } as const;
      const waiting = await completeWithWaits(
        harness,
        [{ event: 'review', about: HEAD, subject: pr34, within_minutes: 60 }],
        { item: 'issue-12' }
      );
      const project = await projectKey(harness);
      // A binding that maps no item finds the wait by the event's subject and commit: another
      // pull request, an issue with the same number, or an older commit finds nothing.
      for (const [about, subject] of [
        [HEAD, { kind: 'pr', number: 35 }],
        [HEAD, { kind: 'issue', number: 34 }],
        [OLD, pr34],
        // An event that names no subject, as a check does.
        [HEAD, undefined],
      ] as const) {
        const other = await accept(wakeReceipt(about, { wait: 'review', subject }), project);
        expect((await readReceipt(harness, other)).outcome).toBe('unmatched');
      }
      expect(await harness.store.listOpenItemWaits()).toHaveLength(1);
      const id = await accept(wakeReceipt(HEAD, { wait: 'review', subject: pr34 }), project);
      expect(await readReceipt(harness, id)).toMatchObject({
        outcome: 'matched',
        bindings: [{ itemKey: 'issue-12', waited: { runId: waiting, subject: pr34 } }],
      });
      expect(await harness.store.listOpenItemWaits()).toEqual([]);
    } finally {
      await harness.close();
    }
  });

  // A fork shares its upstream's commits, its `main` and its pull request numbers.
  const forkShared = [
    ['a review', { event: 'review', about: HEAD, subject: { kind: 'pr', number: 34 } }],
    ['a check', { event: 'checks', about: HEAD, subject: null }],
    ['a branch', { event: 'checks', about: { branch: 'main' }, subject: null }],
  ] as const;
  test.each(forkShared)(
    '%s wakes a wait only from a repository of the launch checkout',
    async (_, wait) => {
      const harness = await makeHarness();
      // A fork clone, registered from its fork, whose bindings pin the upstream.
      const checkout = await mkdtemp(join(tmpdir(), 'archon-fork-clone-'));
      try {
        const git = (...args: string[]) => execFileSync('git', ['-C', checkout, ...args]);
        git('init', '-q');
        git('remote', 'add', 'origin', 'https://github.com/me/repo.git');
        git('remote', 'add', 'upstream', 'https://github.com/owner/repo.git');
        await harness.db.query(
          'UPDATE remote_agent_codebases SET repository_url = $1 WHERE id = $2',
          ['https://github.com/me/repo.git', CONFORMANCE_CODEBASE_ID]
        );
        await completeWithWaits(harness, [{ ...wait, within_minutes: 60 }], { item: 'issue-12' });
        const project = await projectKey(harness);
        const wake = (path: string) =>
          wakeReceipt(wait.about, {
            wait: wait.event,
            ...(wait.subject && { subject: wait.subject }),
            repo: { host: 'github.com', path },
            cwd: checkout,
          });
        // The same value, in a repository no remote points at.
        const other = await readReceipt(harness, await accept(wake('other/repo'), project));
        expect(other.outcome).toBe('unmatched');
        expect(other.reason).toContain(
          `no remote of launch.cwd '${checkout}' points at github.com/other/repo`
        );
        expect(await harness.store.listOpenItemWaits()).toHaveLength(1);
        // The upstream the bindings pin, spelled as its webhooks may (github.com paths ignore case).
        const upstream = await readReceipt(harness, await accept(wake('Owner/Repo'), project));
        expect(upstream).toMatchObject({ outcome: 'matched', bindings: [{ itemKey: 'issue-12' }] });
        expect(await harness.store.listOpenItemWaits()).toEqual([]);
      } finally {
        await removeTempTree(checkout);
        await harness.close();
      }
    }
  );

  test('a wait that names a subject is met by no event about another, and one that names none takes no subject from links', async () => {
    const harness = await makeHarness();
    try {
      const review = { event: 'review', about: HEAD, within_minutes: 60 };
      // pr-41 waits for a review of pull request 42: its own mapped review does not meet it.
      await completeWithWaits(harness, [{ ...review, subject: { kind: 'pr', number: 42 } }], {
        item: 'pr-41',
      });
      const project = await projectKey(harness);
      // issue-12 names no subject, though pr-34 was part of it when its run completed.
      await harness.store.recordItemLink({
        projectKey: project,
        fromKey: 'pr-34',
        toKey: 'issue-12',
        kind: 'part_of',
        via: 'cli',
        by: null,
        byProof: null,
        fromRun: null,
      });
      await completeWithWaits(harness, [{ ...review, subject: null }], { item: 'issue-12' });
      expect(
        (await harness.store.listOpenItemWaits()).map(wait => wait.subject?.number ?? null).sort()
      ).toEqual([42, null]);
      const mapped = await accept(
        wakeReceipt(HEAD, { wait: 'review', item: 'pr-41', subject: { kind: 'pr', number: 41 } }),
        project
      );
      const linked = await accept(
        wakeReceipt(HEAD, { wait: 'review', subject: { kind: 'pr', number: 34 } }),
        project
      );
      for (const id of [mapped, linked])
        expect((await readReceipt(harness, id)).outcome).toBe('unmatched');
      expect(await harness.store.listOpenItemWaits()).toHaveLength(2);
    } finally {
      await harness.close();
    }
  });

  test('a review observed for one item does not wake another item the binding maps it to', async () => {
    const harness = await makeHarness();
    const root = await mkdtemp(join(tmpdir(), 'archon-observed-mapped-'));
    try {
      const remote = 'https://github.com/acme/widgets.git';
      await harness.db.query(
        'UPDATE remote_agent_codebases SET repository_url = $1 WHERE id = $2',
        [remote, CONFORMANCE_CODEBASE_ID]
      );
      const review = { event: 'review', about: HEAD, subject: null, within_minutes: 60 };
      await completeWithWaits(harness, [review], { item: 'pr-34' });
      const project = await projectKey(harness);
      // A source that, like the GitHub plugin, makes one delivery per observed review and
      // waiting item, for a binding that maps the review to `pr-34`.
      const modulePath = join(root, 'source.ts');
      const directory = join(root, 'events');
      await writeFile(
        modulePath,
        `export default ({ config }) => ({
  receive: async () => ({ status: 'rejected', reason: 'unauthenticated' }),
  observe: async ({ waits, forge }) => {
    const acceptances = [];
    for (const wait of waits) {
      await forge.prReviews({ remote: wait.remote, number: 34 });
      acceptances.push({
        ...config,
        receipt: { ...config.receipt, id: crypto.randomUUID(), deliveryId: config.receipt.deliveryId + wait.itemKey },
        bindings: config.bindings.map(binding => ({ ...binding, wake: { ...binding.wake, observedItemKey: wait.itemKey } })),
      });
    }
    return { acceptances, unserved: [], failed: [] };
  },
});\n`
      );
      // The binding maps the review to `pr-<n>`, until the operator drops `item`.
      const observerFor = async (item: string | undefined) => {
        await writeEventFiles(
          [
            {
              sourceInstanceId: 'github',
              module: modulePath,
              config: wakeReceipt(HEAD, {
                deliveryId: 'observe:review:300:submitted:next-stage:',
                wait: 'review',
                ...(item === undefined ? {} : { item }),
                subject: { kind: 'pr', number: 34 },
              }),
              observe: { everySeconds: 15 },
            },
          ],
          directory
        );
        const sources = await loadTestSourceHost(directory, {
          acceptReceipt: input => acceptStartReceiptFor(input, project),
          isKnownUser: async () => true,
          hasDeliveryReceipt: (source, delivery) =>
            harness.store.hasStartReceiptForDelivery(source, delivery),
          getReceipt: id => harness.store.getStartReceipt(id),
          bells: { ring: async () => undefined, recent: async () => [] },
        });
        const unexpected = async (): Promise<never> => {
          throw new Error('Only reviews are read for a review wait');
        };
        return createItemWaitObserver({
          record: unrecorded,
          sources,
          store: harness.store,
          forge: {
            commitChecks: unexpected,
            branchChecks: unexpected,
            prReviews: async () => ({}) as never,
            prChecks: unexpected,
            issuesWithLabel: unexpected,
            labelAdded: unexpected,
            issuesOpened: unexpected,
          },
        });
      };
      const observer = await observerFor('pr-34');
      const [first] = await observer.pass(new Date('2026-01-01T00:00:00Z'));
      expect(await readReceipt(harness, first?.receipts[0] ?? '')).toMatchObject({
        outcome: 'matched',
        bindings: [{ itemKey: 'pr-34' }],
      });

      // pr-34 waits again at the same commit, and issue-12 waits for a review of pull
      // request 34 there too. The same review observed again starts nothing on either.
      await completeWithWaits(harness, [review], { item: 'pr-34' });
      await completeWithWaits(harness, [{ ...review, subject: { kind: 'pr', number: 34 } }], {
        item: 'issue-12',
      });
      const [second] = await observer.pass(new Date('2026-01-01T00:01:00Z'));
      // pr-34's is a replay of the first delivery; issue-12's meets no wait and is not recorded.
      expect(second?.receipts).toEqual([]);
      expect(second?.replayed).toEqual([first?.receipts[0]]);
      expect(
        await harness.store.hasStartReceiptForDelivery(
          'github',
          'observe:review:300:submitted:next-stage:issue-12'
        )
      ).toBe(false);
      expect(await harness.store.listOpenItemWaits()).toHaveLength(2);

      // The operator drops `item` from the binding: the same review now wakes issue-12.
      const unmapped = await observerFor(undefined);
      const [third] = await unmapped.pass(new Date('2026-01-01T00:02:00Z'));
      expect(third?.receipts).toHaveLength(1);
      expect(await readReceipt(harness, third?.receipts[0] ?? '')).toMatchObject({
        outcome: 'matched',
        bindings: [{ itemKey: 'issue-12' }],
      });
      expect((await harness.store.listOpenItemWaits()).map(wait => wait.subject)).toEqual([null]);
    } finally {
      await removeTempTree(root);
      await harness.close();
    }
  });

  test('an observed review of the pull request a wait names wakes the issue the wait is on', async () => {
    const harness = await makeHarness();
    const root = await mkdtemp(join(tmpdir(), 'archon-observed-review-'));
    try {
      const remote = 'https://github.com/acme/widgets.git';
      await harness.db.query(
        'UPDATE remote_agent_codebases SET repository_url = $1 WHERE id = $2',
        [remote, CONFORMANCE_CODEBASE_ID]
      );
      const pr34 = { kind: 'pr', number: 34 } as const;
      const pr35 = { kind: 'pr', number: 35 } as const;
      const waiting = await completeWithWaits(
        harness,
        [{ event: 'review', about: HEAD, subject: pr34, within_minutes: 60 }],
        { item: 'issue-12' }
      );
      const project = await projectKey(harness);
      // A source that, like the GitHub plugin, reads the reviews of the wait's subject. Each
      // pass is a new delivery, as a newly submitted review would be.
      const modulePath = join(root, 'source.ts');
      const directory = join(root, 'events');
      await writeFile(
        modulePath,
        `export default ({ config }) => ({
  receive: async () => ({ status: 'rejected', reason: 'unauthenticated' }),
  observe: async ({ waits, forge }) => {
    for (const wait of waits) await forge.prReviews({ remote: wait.remote, number: wait.subject.number });
    return { acceptances: [{ ...config, receipt: { ...config.receipt, id: crypto.randomUUID(), deliveryId: config.receipt.deliveryId + ':' + crypto.randomUUID() } }], unserved: [], failed: [] };
  },
});\n`
      );
      await writeEventFiles(
        [
          {
            sourceInstanceId: 'github',
            module: modulePath,
            // As the plugin makes it for a binding that maps no item: the subject, and the
            // item the observation is for.
            config: wakeReceipt(HEAD, {
              deliveryId: 'observe:review:300:submitted:next-stage:issue-12',
              wait: 'review',
              subject: pr34,
              observedItem: 'issue-12',
            }),
            observe: { everySeconds: 15 },
          },
        ],
        directory
      );
      const sources = await loadTestSourceHost(directory, {
        acceptReceipt: input => acceptStartReceiptFor(input, project),
        isKnownUser: async () => true,
        hasDeliveryReceipt: (source, delivery) =>
          harness.store.hasStartReceiptForDelivery(source, delivery),
        getReceipt: id => harness.store.getStartReceipt(id),
        bells: { ring: async () => undefined, recent: async () => [] },
      });
      const reads: string[] = [];
      const unexpected = async (): Promise<never> => {
        throw new Error('Only reviews are read for a review wait');
      };
      const observer = createItemWaitObserver({
        record: unrecorded,
        sources,
        store: harness.store,
        forge: {
          commitChecks: unexpected,
          branchChecks: unexpected,
          prChecks: unexpected,
          prReviews: async request => {
            reads.push(`${request.remote}#${String(request.number)}`);
            // On the second pass the item moves to pull request 35 at the same commit while
            // the read of 34 is out.
            if (reads.length > 1)
              await completeWithWaits(
                harness,
                [{ event: 'review', about: HEAD, subject: pr35, within_minutes: 60 }],
                { item: 'issue-12' }
              );
            return {} as never;
          },
          issuesWithLabel: unexpected,
          labelAdded: unexpected,
          issuesOpened: unexpected,
        },
      });
      const [first] = await observer.pass(new Date('2026-01-01T00:00:00Z'));
      // The engine's guard let the read through: the wait names pull request 34.
      expect(reads).toEqual([`${remote}#34`]);
      expect(await readReceipt(harness, first?.receipts[0] ?? '')).toMatchObject({
        outcome: 'matched',
        bindings: [{ status: 'pending', itemKey: 'issue-12', waited: { runId: waiting } }],
      });

      // The review of 34 read before the item moved on does not meet the wait for 35.
      await completeWithWaits(
        harness,
        [{ event: 'review', about: HEAD, subject: pr34, within_minutes: 60 }],
        { item: 'issue-12' }
      );
      const [late] = await observer.pass(new Date('2026-01-01T00:01:00Z'));
      // It meets no wait, so nothing is recorded.
      expect(late?.receipts).toEqual([]);
      expect((await harness.store.listOpenItemWaits()).map(wait => wait.subject)).toEqual([pr35]);
    } finally {
      await removeTempTree(root);
      await harness.close();
    }
  });

  test('a wait about a branch is read as one on its item, and in attention once overdue', async () => {
    const harness = await makeHarness();
    try {
      const deps = itemDeps(harness);
      const dev = { branch: 'dev' };
      await completeWithWaits(harness, [checks(dev, 60)]);
      const project = await projectKey(harness);
      const itemWaits = async () => (await readItem(deps.queue, project, 'pr-7'))?.waits;
      const overdue = async () =>
        (await listAttentionQueue(deps.queue)).filter(
          item => 'kind' in item && item.kind === 'overdue_wait'
        );
      expect(await itemWaits()).toEqual([
        expect.objectContaining({ event: 'checks', about: dev, overdue: false }),
      ]);
      expect(await overdue()).toEqual([]);
      await harness.db.query('UPDATE remote_agent_item_waits SET deadline_at = $1', [
        new Date(Date.now() - 60_000).toISOString(),
      ]);
      expect(await itemWaits()).toEqual([
        expect.objectContaining({ event: 'checks', about: dev, overdue: true }),
      ]);
      expect(await overdue()).toMatchObject([
        { kind: 'overdue_wait', item: { key: 'pr-7' }, waits: [{ event: 'checks', about: dev }] },
      ]);
    } finally {
      await harness.close();
    }
  });

  test('an open wait is in the attention queue once overdue, until it closes', async () => {
    const harness = await makeHarness();
    try {
      const deps = itemDeps(harness);
      const listed = async () =>
        (await listAttentionQueue(deps.queue)).filter(
          item => 'kind' in item && item.kind === 'overdue_wait'
        );
      await completeWithWaits(harness, [checks(HEAD, 60)]);
      expect(await listed()).toEqual([]);
      // Move the deadline into the past, as the passing of the hour would.
      await harness.db.query('UPDATE remote_agent_item_waits SET deadline_at = $1', [
        new Date(Date.now() - 60_000).toISOString(),
      ]);
      const [overdue] = await listed();
      expect(overdue).toMatchObject({
        kind: 'overdue_wait',
        item: { key: 'pr-7' },
        waitingIn: { workflow: 'host' },
        waits: [{ event: 'checks', about: HEAD }],
        pausedAt: expect.any(String),
      });
      if (overdue === undefined || !('ref' in overdue)) throw new Error('No overdue wait');
      // A late event still meets it.
      await accept(wakeReceipt(HEAD), await projectKey(harness));
      expect(await listed()).toEqual([]);

      // A withdrawal closes it too, and starts nothing.
      await completeWithWaits(harness, [checks(OLD, 1)]);
      await harness.db.query(
        'UPDATE remote_agent_item_waits SET deadline_at = $1 WHERE closed_as IS NULL',
        [new Date(Date.now() - 60_000).toISOString()]
      );
      const [again] = await listed();
      if (again === undefined || !('ref' in again)) throw new Error('No overdue wait');
      expect(await withdrawAttentionItem(deps, again.ref, operator, 'cli')).toMatchObject({
        kind: 'withdrawn',
        startReceipts: [],
      });
      expect(await listed()).toEqual([]);
      expect(await withdrawAttentionItem(deps, again.ref, operator, 'cli')).toMatchObject({
        kind: 'unchanged',
      });
    } finally {
      await harness.close();
    }
  });
}
