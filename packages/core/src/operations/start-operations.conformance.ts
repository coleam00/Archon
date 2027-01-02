/**
 * The start operations' conformance (and the hand-off retry's refusals) fixtures: every surface (core called directly, the CLI,
 * HTTP) runs them through its own transport, from `runOperatorConformance`, and must return
 * the same result, or the same refusal, for the same input. The surfaces under test start
 * nothing they write, so a retried start stays `pending` for its host's drain. The repairs of
 * a stuck start (`startWithdraw`, `startRecoverPreparation`) are checked against what the
 * store then holds.
 */
import { describe, expect, test } from 'bun:test';
import type { SourceReceiptAcceptance } from '@archon/workflows/schemas/resource-start';
import type { ConformanceHost, SurfaceOutcome } from './operation.conformance';
import { existsSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  RESOURCE_START_METADATA_KEY,
  type PreparedWorkflowLaunch,
  type ResourceStartRunMetadata,
} from '@archon/workflows/schemas/resource-start';
import type { RefusalOf } from './operation';
import type { OperatorOperations } from './operator-operations';
import type { StartRetryRefusal } from './start-operations';

type HandOffRefusal = RefusalOf<OperatorOperations['triggerRetryHandOff']>;
import { getDatabase } from '../db/connection';

/** The start operations' fixtures, over the install `host` opens. */
export function startConformance(host: ConformanceHost): void {
  describe('start operations', () => {
    const { call } = host;

    const receipt = (): SourceReceiptAcceptance['receipt'] => {
      const id = crypto.randomUUID();
      return {
        id,
        sourceInstanceId: 'fire',
        deliveryId: id,
        contentDigest: id,
        receivedAt: new Date().toISOString(),
        occurredAt: null,
        sourceActor: null,
        itemKey: `retry-${id}`,
      };
    };

    const LIMIT = { name: 'build-rounds', starts: 2 };
    const PR = { repo: { host: 'github.com', path: 'acme/widgets' }, number: 7 };

    /**
     * A webhook delivery that started binding `build` with inputs mapped from its event, refused
     * in preparation because no default provider is set; on item `itemKey` when named, and on none when null.
     */
    async function refusedDelivery(itemKey?: string | null): Promise<string> {
      const fired = {
        ...receipt(),
        sourceActor: { source: 'github', id: 'octo' },
        ...(itemKey === undefined ? {} : { itemKey: itemKey ?? undefined }),
      };
      await host.store.acceptStartReceipt({
        receipt: fired,
        outcome: 'matched',
        bindings: [
          {
            bindingId: 'build',
            bindingRevision: 'r1',
            hostId: 'host',
            runAsUserId: 'operator',
            resource: 'pool',
            capacity: 1,
            overlap: 'queue',
            launch: {
              cwd: host.home,
              workflowName: 'build',
              inputs: { goal: 'ship' },
              isolation: { kind: 'in-place' },
            },
            eventInputs: { pr: 7 },
            // What the snapshot must keep, or a retry would start more than the binding may.
            limit: LIMIT,
            checkoutPr: PR,
          },
        ],
      });
      const identity = { receiptId: fired.id, bindingId: 'build', ownerId: crypto.randomUUID() };
      if (!(await host.store.claimStartBindingPreparation(identity)))
        throw new Error('the start was not claimed');
      await host.store.failStartBindingPreparation({
        ...identity,
        error: 'launch_preparation_failed',
        refusal: 'no_default_provider',
      });
      return fired.id;
    }

    /** A source that refused bindings while mapping its event: they recorded no start. */
    async function refusedWhileMapping(
      bindingIds: readonly string[],
      message?: { source: string; receivedAt: string }
    ): Promise<string> {
      const delivered =
        message === undefined
          ? receipt()
          : {
              ...receipt(),
              itemKey: undefined,
              sourceInstanceId: message.source,
              receivedAt: message.receivedAt,
            };
      await host.store.acceptStartReceipt({
        receipt: delivered,
        outcome: 'unmatched',
        bindings: [],
        evaluatedBindings: bindingIds.map(bindingId => ({
          bindingId,
          bindingRevision: null,
          status: 'rejected' as const,
          reason: 'the item mapping named nothing',
          ...(message === undefined
            ? {}
            : { fault: { kind: 'item' as const, field: '/number', problem: 'missing' as const } }),
        })),
      });
      return delivered.id;
    }

    // The message is prose for whoever reads it, so only its presence is compared.
    const refused = (
      code: StartRetryRefusal['code'] | HandOffRefusal['code'],
      fields: object = {}
    ): SurfaceOutcome => ({
      ok: false,
      refusal: { code, message: expect.any(String), ...fields } as
        | StartRetryRefusal
        | HandOffRefusal,
    });

    test('a refused webhook start starts again as recorded, once; a second retry replays it', async () => {
      const refusedId = await refusedDelivery();
      const first = await call('startRetry', { start: refusedId });
      const start = {
        receiptId: expect.any(String),
        outcome: 'matched',
        bindings: [
          {
            startId: expect.any(String),
            bindingId: 'build',
            hostId: 'host',
            workflow: 'build',
            status: 'pending',
            error: null,
            retry: null,
            retryable: false,
            refusal: null,
            disposition: null, // Not yet prepared, so admission has decided nothing.
            withdrawn: false,
            replacedBy: null,
          },
        ],
      };
      expect(first).toEqual({
        ok: true,
        result: {
          startId: expect.any(String),
          receiptId: expect.any(String),
          retries: refusedId,
          retriesStartId: expect.any(String),
          bindingId: 'build',
          replay: false,
          granted: false,
          bindingRevision: 'r1',
          snapshot: true,
          start,
        },
      });
      if (!first.ok) throw new Error('the retry was refused');
      const { receiptId } = first.result as { receiptId: string };
      const retry = await host.store.getStartReceipt(receiptId);
      expect(retry?.retries).toBe(refusedId);
      // The recorded inputs, not typed ones: the binding's own and those mapped from the event.
      expect(retry?.bindings[0]?.intent?.launch.inputs).toEqual({ goal: 'ship' });
      expect(retry?.bindings[0]?.intent?.eventInputs).toEqual({ pr: 7 });
      // The binding's run-as user, never the source actor (`octo`) that delivered the event.
      expect(retry?.bindings[0]?.intent).toMatchObject({
        limit: LIMIT,
        checkoutPr: PR,
        runAsUserId: 'operator',
        // The recorded pool, not one named after the workflow: admission counts capacity by it.
        resource: 'pool',
      });
      // The refused receipt keeps its refusal.
      expect((await host.store.getStartReceipt(refusedId))?.bindings[0]?.status).toBe('rejected');

      expect(await call('startRetry', { start: refusedId, binding: 'build' })).toEqual({
        ok: true,
        result: expect.objectContaining({ receiptId, replay: true, retries: refusedId }),
      });
    });

    test('two retries of one start at once write one receipt, and the other is its replay', async () => {
      const refusedId = await refusedDelivery();
      const both = await Promise.all([
        host.deps.startRetry.retry(refusedId, undefined),
        host.deps.startRetry.retry(refusedId, undefined),
      ]);
      const written = both.map(result => (result.kind === 'retried' ? result : undefined));
      expect(new Set(written.map(result => result?.receiptId)).size).toBe(1);
      expect(written.map(result => result?.replay).sort()).toEqual([false, true]);
    });

    test('names what it cannot retry', async () => {
      expect(await call('startRetry', { start: crypto.randomUUID() })).toEqual(
        refused('unknown_start')
      );
      const refusedId = await refusedDelivery();
      const retried = await call('startRetry', { start: refusedId });
      if (!retried.ok) throw new Error('the retry was refused');
      // The retry's own start is pending, not refused.
      const { receiptId } = retried.result as { receiptId: string };
      expect(await call('startRetry', { start: receiptId })).toEqual(refused('not_refused'));
      expect(await call('startRetry', { start: refusedId, binding: 'other' })).toEqual(
        refused('not_refused')
      );
      // Refused while mapping: no start was recorded to start again.
      const unmapped = await refusedWhileMapping(['label']);
      expect(await call('startRetry', { start: unmapped })).toEqual(refused('not_retryable'));
      const several = await refusedWhileMapping(['a', 'b']);
      expect(await call('startRetry', { start: several })).toEqual(
        refused('binding_required', { refused: ['a', 'b'] })
      );
      expect(await call('startRetry', { start: refusedId, extra: true })).toEqual(
        refused('input_invalid')
      );
      // `sameFault` takes the messages of one entry, so a start that is none has no others, and
      // it is no grant.
      expect(await call('startRetry', { start: refusedId, sameFault: true })).toEqual(
        refused('no_message_fault')
      );
      expect(await call('startRetry', { start: crypto.randomUUID(), sameFault: true })).toEqual(
        refused('unknown_start')
      );
      expect(await call('startRetry', { start: refusedId, sameFault: true, grant: true })).toEqual(
        refused('input_invalid')
      );
      // A message Archon did not keep is reported with why, not dropped.
      const unkept = await refusedWhileMapping(['alerts'], {
        source: 'unkept-mail',
        receivedAt: new Date().toISOString(),
      });
      expect(await call('startRetry', { start: unkept, sameFault: true })).toEqual({
        ok: true,
        result: {
          bindingId: 'alerts',
          started: [],
          notStarted: [
            { startId: expect.any(String), receiptId: unkept, reason: expect.any(String) },
          ],
        },
      });
      // By a stopped item's ref: a ref of another kind, or a run that does not exist, names none.
      expect(await call('triggerRetryHandOff', { ref: `stopped:${crypto.randomUUID()}` })).toEqual(
        refused('unknown_ref')
      );
      expect(await call('triggerRetryHandOff', { ref: 'not-a-stop' })).toEqual(
        refused('unknown_ref')
      );
    });

    /** A launch on the install's project whose captured source is a real directory. */
    async function launchWithSource(
      origin?: ResourceStartRunMetadata
    ): Promise<{ launch: PreparedWorkflowLaunch; root: string }> {
      const id = crypto.randomUUID();
      const root = join(host.home, 'sources', id);
      await mkdir(root, { recursive: true });
      await writeFile(join(root, 'workflow.yaml'), 'frozen');
      const launch: PreparedWorkflowLaunch = {
        version: 2,
        run: {
          id,
          workflow_name: 'build',
          codebase_id: host.codebaseId,
          user_message: '',
          metadata: {
            ...(origin === undefined ? {} : { [RESOURCE_START_METADATA_KEY]: origin }),
            workflow_source: {
              version: 1,
              root,
              origin: host.home,
              captured_at: new Date().toISOString(),
              digest: 'frozen',
              file_count: 1,
              byte_count: 6,
            },
          },
        },
        execution: { cwd: host.home, conversationId: id, isolation: { kind: 'in-place' } },
      };
      return { launch, root };
    }

    const ONE_ROUND = { name: 'grant-rounds', starts: 1 };

    /** Prepare binding `build` of `receiptId` through admission; a run it starts completes. */
    async function prepare(receiptId: string) {
      const identity = { receiptId, bindingId: 'build', ownerId: crypto.randomUUID() };
      if (!(await host.store.claimStartBindingPreparation(identity)))
        throw new Error('the start was not claimed');
      const { launch } = await launchWithSource();
      const result = await host.store.completeStartBindingPreparation({ ...identity, launch });
      if (result?.status === 'admitted') {
        await host.store.claimPendingWorkflowRun(result.runId);
        await host.store.completeWorkflowRun(result.runId, { duration_ms: 1 });
      }
      return result;
    }

    /** A fired start of `build` on item `itemKey` under `ONE_ROUND`, prepared through admission. */
    async function limitedStart(itemKey: string) {
      const fired = { ...receipt(), itemKey };
      await host.store.acceptStartReceipt({
        receipt: fired,
        outcome: 'matched',
        bindings: [
          {
            bindingId: 'build',
            bindingRevision: 'r1',
            hostId: 'host',
            runAsUserId: 'operator',
            resource: `grant-${itemKey}`,
            overlap: 'queue',
            launch: {
              cwd: host.home,
              workflowName: 'build',
              inputs: {},
              isolation: { kind: 'in-place' },
            },
            limit: ONE_ROUND,
          },
        ],
      });
      return { receiptId: fired.id, status: (await prepare(fired.id))?.status };
    }

    test('a granted retry starts a start refused at its used limit once more, counted as granted', async () => {
      const itemKey = `grant-${crypto.randomUUID()}`;
      expect((await limitedStart(itemKey)).status).toBe('admitted');
      const atLimit = await limitedStart(itemKey);
      expect(atLimit.status).toBe('refused');

      // Only a refusal at a start limit is granted past one, even one that stops the same item.
      expect(
        await call('startRetry', { start: await refusedDelivery(itemKey), grant: true })
      ).toEqual(refused('not_grantable'));
      const granted = await call('startRetry', { start: atLimit.receiptId, grant: true });
      expect(granted).toMatchObject({
        ok: true,
        result: { retries: atLimit.receiptId, granted: true, replay: false },
      });
      if (!granted.ok) throw new Error('the grant was refused');
      const { receiptId } = granted.result as { receiptId: string };
      // A second grant of the same refusal writes nothing.
      expect(await call('startRetry', { start: atLimit.receiptId, grant: true })).toEqual(
        refused('not_grantable')
      );

      const admitted = await prepare(receiptId);
      if (admitted?.status !== 'admitted') throw new Error('the granted retry was not admitted');
      const [grant] = (
        await getDatabase().query<{ request_id: string | null; via: string }>(
          'SELECT request_id, via FROM remote_agent_start_grants WHERE retry_receipt_id = $1',
          [receiptId]
        )
      ).rows;
      expect(grant?.request_id).toEqual(expect.any(String));
      expect(grant?.via).toEqual(expect.any(String));
      const run = await host.store.getWorkflowRun(admitted.runId);
      expect((await host.store.readItemStartLimits(run?.item_id ?? '')).limits).toEqual([
        expect.objectContaining({ name: 'grant-rounds', starts: 1, granted: 1, used: 2, left: 0 }),
      ]);

      // The grant is used: a plain retry of the next refusal is refused at the limit again.
      const again = await limitedStart(itemKey);
      expect(again.status).toBe('refused');
      const plain = await call('startRetry', { start: again.receiptId });
      expect(plain).toMatchObject({ ok: true, result: { granted: false } });
      if (!plain.ok) throw new Error('the retry was refused');
      expect(await prepare((plain.result as { receiptId: string }).receiptId)).toMatchObject({
        status: 'refused',
      });
    });

    const grantsOf = async (refusalId: string) =>
      (
        await getDatabase().query(
          'SELECT 1 FROM remote_agent_start_grants WHERE refusal_receipt_id = $1',
          [refusalId]
        )
      ).rows.length;

    test('a grant is refused, writing nothing, once an operator ended the item', async () => {
      const itemKey = `grant-held-${crypto.randomUUID()}`;
      const first = await limitedStart(itemKey);
      const atLimit = await limitedStart(itemKey);
      expect(atLimit.status).toBe('refused');
      const runId = (await host.store.getStartReceipt(first.receiptId))?.bindings[0]?.startId ?? '';
      await host.store.cancelWorkflowRun(runId);
      const itemId = (await host.store.getWorkflowRun(runId))?.item_id ?? '';
      const act = { via: 'cli', by: null, byProof: null, fromRun: null } as const;
      await host.store.recordItemEnd({ itemId, key: itemKey, reason: 'Done.', ...act });
      expect(await call('startRetry', { start: atLimit.receiptId, grant: true })).toEqual(
        refused('not_grantable')
      );
      expect(await grantsOf(atLimit.receiptId)).toBe(0);
    });

    // Who may grant is fixed here, not read from the declaration: a grant raises a limit.
    if (host.signsIn)
      test('a signed-in member may not grant a start past its limit, and nothing is written', async () => {
        const { signedIn } = await import('./operator-permissions.conformance');
        const itemKey = `grant-member-${crypto.randomUUID()}`;
        expect((await limitedStart(itemKey)).status).toBe('admitted');
        const atLimit = await limitedStart(itemKey);
        expect(
          await host.callAs(await signedIn(host, 'member'), 'startRetry', {
            start: atLimit.receiptId,
            grant: true,
          })
        ).toEqual(refused('not_permitted'));
        expect(await grantsOf(atLimit.receiptId)).toBe(0);
      });

    test('withdraw takes an untouched queued start off its queue with its source, and refuses an admitted one', async () => {
      const resource = `withdraw-${crypto.randomUUID()}`;
      const [first, second] = [await launchWithSource(), await launchWithSource()];
      for (const { launch } of [first, second])
        await host.store.admitResourceStart({
          resource,
          capacity: 1,
          hostId: 'withdraw-host',
          overlap: 'queue',
          launch,
        });
      const admitted = first.launch.run.id;
      const queued = second.launch.run.id;
      expect(await call('startWithdraw', { start: admitted })).toEqual({
        ok: false,
        refusal: { code: 'not_queued', message: expect.any(String) },
      });
      expect(existsSync(first.root)).toBe(true);
      expect(await call('startWithdraw', { start: queued })).toEqual({
        ok: true,
        result: { startId: queued, requestId: queued, source: 'released' },
      });
      expect((await host.store.getResourceStartRequest(queued))?.status).toBe('withdrawn');
      expect(existsSync(second.root)).toBe(false);
      // Withdrawn, it is no longer queued.
      expect(await call('startWithdraw', { start: queued })).toMatchObject({
        ok: false,
        refusal: { code: 'not_queued' },
      });
    });

    /** Refused as `code`, its message holding each of `says`. */
    async function withdrawRefused(
      input: { start: string; binding?: string; sameFault?: true },
      code: string,
      fields: object = {},
      ...says: string[]
    ): Promise<void> {
      const outcome = await call('startWithdraw', input);
      expect(outcome).toEqual({
        ok: false,
        refusal: { code, message: expect.any(String), ...fields } as StartRetryRefusal,
      });
      if (!outcome.ok) for (const said of says) expect(outcome.refusal.message).toContain(said);
    }

    /** A receipt whose starts of the bindings named wait to be prepared on a host nothing drains. */
    async function waitingStarts(first: string, ...others: string[]): Promise<string> {
      const fired = receipt();
      const start = (bindingId: string) => ({
        bindingId,
        bindingRevision: null,
        hostId: 'withdraw-host',
        runAsUserId: 'operator',
        resource: `withdraw-${fired.id}`,
        capacity: 1,
        overlap: 'queue' as const,
        launch: {
          cwd: host.home,
          workflowName: 'build',
          inputs: {},
          isolation: { kind: 'in-place' as const },
        },
      });
      await host.store.acceptStartReceipt({
        receipt: fired,
        outcome: 'matched',
        bindings: [start(first), ...others.map(start)],
      });
      return fired.id;
    }

    test('withdraw says an id names nothing, and nothing more', async () => {
      const id = crypto.randomUUID();
      for (const start of [id, 'nonsense'])
        await withdrawRefused(
          { start },
          'unknown_start',
          {},
          `No start and no start receipt has id ${start}.`
        );
    });

    test('withdraw leaves a start another process is preparing to it, naming its owner', async () => {
      const receiptId = await waitingStarts('build');
      const identity = { receiptId, bindingId: 'build', ownerId: 'preparing-owner' };
      expect(await host.store.claimStartBindingPreparation(identity)).toBe(true);
      const claimed = await host.store.getStartReceipt(receiptId);
      await withdrawRefused(
        { start: receiptId },
        'preparing',
        {},
        'preparing-owner',
        'archon start recover-preparation'
      );
      expect(await host.store.getStartReceipt(receiptId)).toEqual(claimed);
    });

    test('withdraw of a receipt with several waiting starts takes only the binding named', async () => {
      const receiptId = await waitingStarts('build', 'review');
      await withdrawRefused({ start: receiptId }, 'binding_required', {
        bindings: ['build', 'review'],
      });
      await withdrawRefused(
        { start: receiptId, binding: 'other' },
        'unknown_start',
        {},
        'build, review'
      );
      expect(await call('startWithdraw', { start: receiptId, binding: 'review' })).toEqual({
        ok: true,
        result: {
          startId: expect.any(String),
          receiptId,
          bindingId: 'review',
          source: 'not_captured',
          from: 'unprepared',
        },
      });
      expect((await host.store.getStartReceipt(receiptId))?.bindings).toMatchObject([
        { bindingId: 'build', status: 'pending', withdrawn: false },
        { bindingId: 'review', status: 'complete', withdrawn: true },
      ]);
    });

    test('each start of a receipt is withdrawn by its own id, with no binding named', async () => {
      const receiptId = await waitingStarts('build', 'review');
      const [build, review] = (await host.store.getStartReceipt(receiptId))?.bindings ?? [];
      const reviewId = review?.startId ?? '';
      expect(reviewId).not.toBe(build?.startId ?? '');
      expect(await call('startWithdraw', { start: reviewId })).toEqual({
        ok: true,
        result: {
          startId: reviewId,
          receiptId,
          bindingId: 'review',
          source: 'not_captured',
          from: 'unprepared',
        },
      });
      const left = (await host.store.getStartReceipt(receiptId))?.bindings;
      expect(left?.map(binding => [binding.bindingId, binding.withdrawn])).toEqual([
        ['build', false],
        ['review', true],
      ]);
      expect(await call('startWithdraw', { start: build?.startId ?? '' })).toMatchObject({
        ok: true,
        result: { bindingId: 'build' },
      });
    });

    test('what is said of a start named by its id names it so, and sends no one on with its receipt', async () => {
      const receiptId = await waitingStarts('build', 'review');
      const start = (await host.store.getStartReceipt(receiptId))?.bindings[0]?.startId ?? '';
      const says = async (name: 'startRetry' | 'startWithdraw', ...said: string[]) => {
        const outcome = await call(name, { start });
        const code = name === 'startRetry' ? 'not_refused' : 'not_queued';
        expect(outcome).toMatchObject({ ok: false, refusal: { code } });
        if (outcome.ok) return;
        for (const text of said) expect(outcome.refusal.message).toContain(text);
        expect(outcome.refusal.message).not.toContain(receiptId);
      };
      await says('startRetry', `Start ${start} was not refused: it is pending`);
      await call('startWithdraw', { start });
      await says(
        'startWithdraw',
        `Start ${start} cannot be withdrawn: it was already withdrawn`,
        `archon start inspect ${start}`
      );
    });

    test('a start named with a binding that did not make it is refused as found, and left alone', async () => {
      const receiptId = await waitingStarts('build', 'review');
      const before = await host.store.getStartReceipt(receiptId);
      const start = before?.bindings[0]?.startId ?? '';
      const input = { start, binding: 'review' };
      for (const outcome of [
        await call('startWithdraw', input),
        await call('startWithdraw', { ...input, sameFault: true }),
        await call('startRetry', input),
        await call('startRetry', { ...input, sameFault: true }),
        await call('startRecoverPreparation', { ...input, owner: 'owner', yes: true }),
      ]) {
        expect(outcome).toEqual(refused('input_invalid'));
        if (!outcome.ok)
          expect(outcome.refusal.message).toContain(
            `Start ${start} was made by binding build, not review`
          );
      }
      expect(await host.store.getStartReceipt(receiptId)).toEqual(before);
    });

    /** A start of binding `build` that queued behind a run holding its slot. */
    async function queuedStart() {
      const receiptId = await waitingStarts('build');
      const start = { receiptId, bindingId: 'build' };
      const [holder, queued] = [await launchWithSource(), await launchWithSource(start)];
      const slot = { resource: `withdraw-${receiptId}`, capacity: 1, hostId: 'withdraw-host' };
      await host.store.admitResourceStart({ ...slot, overlap: 'queue', launch: holder.launch });
      const identity = { ...start, ownerId: 'owner' };
      expect(await host.store.claimStartBindingPreparation(identity)).toBe(true);
      expect(
        await host.store.completeStartBindingPreparation({ ...identity, launch: queued.launch })
      ).toMatchObject({ status: 'queued' });
      return { start, requestId: queued.launch.run.id, root: queued.root };
    }

    test('withdraw drops a refused start on no item, keeps its reason and records who did it, and no retry starts it', async () => {
      const receiptId = await refusedDelivery(null);
      expect(await call('startWithdraw', { start: receiptId })).toEqual({
        ok: true,
        result: {
          startId: expect.any(String),
          receiptId,
          bindingId: 'build',
          source: 'not_captured',
          from: 'refused',
        },
      });
      const receipts = (await host.store.listStartReceipts()).length;
      const withdrawn = await host.store.getStartReceipt(receiptId);
      expect(withdrawn?.bindings).toMatchObject([
        {
          status: 'complete',
          withdrawn: true,
          error: 'launch_preparation_failed',
          refusal: { reason: 'no_default_provider' },
          withdrawal: { via: expect.any(String), at: expect.any(String), fromRun: null },
        },
      ]);
      for (const input of [{ start: receiptId }, { start: receiptId, binding: 'build' }]) {
        const retried = await call('startRetry', input);
        expect(retried).toEqual(refused('not_refused'));
        if (!retried.ok)
          expect(retried.refusal.message).toContain('was refused and then withdrawn');
      }
      await withdrawRefused({ start: receiptId }, 'not_queued', {}, 'was already withdrawn');
      expect(await host.store.listStartReceipts()).toHaveLength(receipts);
    });

    test('withdraw with sameFault takes every message of the fault up to the one named, and nothing else', async () => {
      const source = `pager-${crypto.randomUUID()}`;
      const at = (minute: number) => ({ source, receivedAt: `2026-01-01T00:0${minute}:00.000Z` });
      await refusedWhileMapping(['alerts'], at(1));
      const newest = await refusedWhileMapping(['alerts'], at(2));
      const later = await refusedWhileMapping(['alerts', 'other'], at(3));
      const input = { start: newest, sameFault: true } as const;
      expect(await call('startWithdraw', input)).toEqual({
        ok: true,
        result: {
          startId: expect.any(String),
          receiptId: newest,
          bindingId: 'alerts',
          source: 'not_captured',
          from: 'refused',
          messages: 2,
        },
      });
      const listed = (await host.store.listRefusedStarts())
        .filter(start => start.messages?.source === source)
        .map(start => [start.receiptId, start.bindingId, start.messages?.count]);
      expect(listed.sort()).toEqual([
        [later, 'alerts', 1],
        [later, 'other', 1],
      ]);
      await withdrawRefused(input, 'not_queued');
      await withdrawRefused({ start: later, sameFault: true }, 'binding_required', {
        bindings: ['alerts', 'other'],
      });
      // A start refused for another reason is left as it was.
      await withdrawRefused({ start: crypto.randomUUID(), sameFault: true }, 'unknown_start');
      const other = await refusedDelivery(null);
      await withdrawRefused({ start: other, sameFault: true }, 'no_message_fault');
      expect((await host.store.getStartReceipt(other))?.bindings).toMatchObject([
        { status: 'rejected', withdrawn: false },
      ]);
    });

    test('withdraw of a refused start another retried names the retry', async () => {
      const receiptId = await refusedDelivery();
      const retried = await call('startRetry', { start: receiptId });
      const retry = retried.ok ? (retried.result as { startId: string }).startId : '';
      await withdrawRefused({ start: receiptId }, 'not_queued', {}, `retried as start ${retry}`);
    });

    test('withdraw leaves a refused start that stops its item, naming the retry and the item end', async () => {
      const itemKey = `issue-${crypto.randomUUID()}`;
      const receiptId = await refusedDelivery(itemKey);
      const before = await host.store.getStartReceipt(receiptId);
      await withdrawRefused(
        { start: receiptId },
        'stops_item',
        {},
        `archon start retry --start ${before?.bindings[0]?.startId}`,
        'archon item end',
        `--item ${itemKey}`
      );
      expect(await host.store.getStartReceipt(receiptId)).toEqual(before);
      expect((await host.store.listRefusedStarts()).map(start => start.receiptId)).toContain(
        receiptId
      );
    });

    test('withdraw by its receipt takes a start that has queued off its queue', async () => {
      const { start, requestId, root } = await queuedStart();
      expect(await call('startWithdraw', { start: start.receiptId })).toEqual({
        ok: true,
        result: { startId: requestId, requestId, source: 'released' },
      });
      expect(existsSync(root)).toBe(false);
      expect((await host.store.getStartReceipt(start.receiptId))?.bindings).toMatchObject([
        { requestStatus: 'withdrawn', withdrawn: true },
      ]);
    });

    test('withdraw by its request takes a start a drain sent back to preparation, which still waits', async () => {
      const { start, requestId } = await queuedStart();
      expect(
        await host.store.returnQueuedStartToPreparation({ ...start, requestId })
      ).not.toBeNull();
      expect(await call('startWithdraw', { start: requestId })).toEqual({
        ok: true,
        result: {
          startId: expect.any(String),
          ...start,
          source: 'not_captured',
          from: 'unprepared',
        },
      });
      expect((await host.store.getStartReceipt(start.receiptId))?.bindings).toMatchObject([
        { status: 'complete', withdrawn: true },
      ]);
      await withdrawRefused({ start: requestId }, 'not_queued', {}, 'was already withdrawn');
    });

    test('recover-preparation resets only with yes and the recorded owner', async () => {
      const fired = receipt();
      await host.store.acceptStartReceipt({
        receipt: fired,
        outcome: 'matched',
        bindings: [
          {
            bindingId: 'build',
            bindingRevision: 'r1',
            hostId: 'host',
            runAsUserId: 'operator',
            resource: 'pool',
            capacity: 1,
            overlap: 'queue',
            launch: {
              cwd: host.home,
              workflowName: 'build',
              inputs: {},
              isolation: { kind: 'in-place' },
            },
          },
        ],
      });
      const identity = { receiptId: fired.id, bindingId: 'build', ownerId: 'stopped-owner' };
      expect(await host.store.claimStartBindingPreparation(identity)).toBe(true);
      const claimed = await host.store.getStartReceipt(fired.id);
      const input = { start: fired.id, owner: 'stopped-owner' };
      expect(await call('startRecoverPreparation', input)).toMatchObject({
        ok: false,
        refusal: { code: 'input_invalid' },
      });
      expect(
        await call('startRecoverPreparation', { ...input, owner: 'other', yes: true })
      ).toEqual({ ok: false, refusal: { code: 'owner_changed', message: expect.any(String) } });
      expect(await host.store.getStartReceipt(fired.id)).toEqual(claimed);
      expect(await call('startRecoverPreparation', { ...input, yes: true })).toEqual({
        ok: true,
        result: { startId: claimed?.bindings[0]?.startId, receiptId: fired.id, bindingId: 'build' },
      });
      // Pending again, so the next preparer claims it.
      expect(
        await host.store.claimStartBindingPreparation({ ...identity, ownerId: 'next-owner' })
      ).toBe(true);
    });
  });
}
