/**
 * The trigger operations' conformance fixtures: every surface (core called directly, the CLI,
 * HTTP) runs them through its own transport, from `runOperatorConformance`, and must return
 * the same result, or the same refusal, for the same input. The surfaces under test start
 * nothing they write, so a retried start stays `pending` for its host's drain. The repairs of
 * a stuck start (`triggerWithdraw`, `triggerRecoverPreparation`) are checked against what the
 * store then holds.
 */
import { describe, expect, test } from 'bun:test';
import type { SourceReceiptAcceptance } from '@archon/workflows/schemas/resource-start';
import type { ConformanceHost, SurfaceOutcome } from './operation.conformance';
import { existsSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { PreparedWorkflowLaunch } from '@archon/workflows/schemas/resource-start';
import { resourceStartFixtures } from '@archon/workflows/store-conformance';
import type { TriggerRetryRefusal } from './trigger-operations';

/** The trigger operations' fixtures, over the install `host` opens. */
export function triggerConformance(host: ConformanceHost): void {
  describe('trigger operations', () => {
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
     * in preparation because no default provider is set.
     */
    async function refusedDelivery(): Promise<string> {
      const fired = { ...receipt(), sourceActor: { source: 'github', id: 'octo' } };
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
        retryable: false,
        refusal: 'no_default_provider',
      });
      return fired.id;
    }

    /** A source that refused bindings while mapping its event: they recorded no start. */
    async function refusedWhileMapping(bindingIds: readonly string[]): Promise<string> {
      const delivered = receipt();
      await host.store.acceptStartReceipt({
        receipt: delivered,
        outcome: 'unmatched',
        bindings: [],
        evaluatedBindings: bindingIds.map(bindingId => ({
          bindingId,
          bindingRevision: null,
          status: 'rejected' as const,
          reason: 'the item mapping named nothing',
        })),
      });
      return delivered.id;
    }

    // The message is prose for whoever reads it, so only its presence is compared.
    const refused = (code: TriggerRetryRefusal['code'], fields: object = {}): SurfaceOutcome => ({
      ok: false,
      refusal: { code, message: expect.any(String), ...fields } as TriggerRetryRefusal,
    });

    test('a refused webhook start starts again as recorded, once; a second retry replays it', async () => {
      const refusedId = await refusedDelivery();
      const first = await call('triggerRetry', { receipt: refusedId });
      const start = {
        receiptId: expect.any(String),
        outcome: 'matched',
        bindings: [
          {
            bindingId: 'build',
            hostId: 'host',
            workflow: 'build',
            status: 'pending',
            error: null,
            retryable: false,
            // Not yet prepared, so admission has decided nothing.
            disposition: null,
          },
        ],
      };
      expect(first).toEqual({
        ok: true,
        result: {
          receiptId: expect.any(String),
          retries: refusedId,
          bindingId: 'build',
          replay: false,
          bindingRevision: 'r1',
          snapshot: true,
          granted: null,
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

      expect(await call('triggerRetry', { receipt: refusedId, binding: 'build' })).toEqual({
        ok: true,
        result: expect.objectContaining({ receiptId, replay: true, retries: refusedId }),
      });
    });

    test('two retries of one start at once write one receipt, and the other is its replay', async () => {
      const refusedId = await refusedDelivery();
      const both = await Promise.all([
        host.deps.triggerRetry.retry(refusedId, undefined, undefined),
        host.deps.triggerRetry.retry(refusedId, undefined, undefined),
      ]);
      const written = both.map(result => (result.kind === 'retried' ? result : undefined));
      expect(new Set(written.map(result => result?.receiptId)).size).toBe(1);
      expect(written.map(result => result?.replay).sort()).toEqual([false, true]);
    });

    test('names what it cannot retry', async () => {
      expect(await call('triggerRetry', { receipt: crypto.randomUUID() })).toEqual(
        refused('unknown_receipt')
      );
      const refusedId = await refusedDelivery();
      const retried = await call('triggerRetry', { receipt: refusedId });
      if (!retried.ok) throw new Error('the retry was refused');
      // The retry's own start is pending, not refused.
      const { receiptId } = retried.result as { receiptId: string };
      expect(await call('triggerRetry', { receipt: receiptId })).toEqual(refused('not_refused'));
      expect(await call('triggerRetry', { receipt: refusedId, binding: 'other' })).toEqual(
        refused('not_refused')
      );
      // Refused while mapping: no start was recorded to start again.
      const unmapped = await refusedWhileMapping(['label']);
      expect(await call('triggerRetry', { receipt: unmapped })).toEqual(refused('not_retryable'));
      const several = await refusedWhileMapping(['a', 'b']);
      expect(await call('triggerRetry', { receipt: several })).toEqual(
        refused('binding_required', { refused: ['a', 'b'] })
      );
      expect(await call('triggerRetry', { receipt: refusedId, extra: true })).toEqual(
        refused('input_invalid')
      );
      // A grant raises only the start limit a start was refused at; this one has a cause to fix.
      expect(await call('triggerRetry', { receipt: refusedId, grant: true })).toEqual(
        refused('not_grantable')
      );
      // A hand-off retry takes no grant.
      expect(await call('triggerRetry', { ref: 'stopped:x', grant: true })).toEqual(
        refused('input_invalid')
      );
      // By a stopped item's ref: a ref of another kind, or a run that does not exist, names none.
      expect(await call('triggerRetry', { ref: `stopped:${crypto.randomUUID()}` })).toEqual(
        refused('unknown_ref')
      );
      expect(await call('triggerRetry', { ref: 'not-a-stop' })).toEqual(refused('unknown_ref'));
      // One target at a time.
      expect(await call('triggerRetry', { receipt: refusedId, ref: 'stopped:x' })).toEqual(
        refused('input_invalid')
      );
    });

    /**
     * A binding start of workflow `build` on item `key` of the install's project, prepared and
     * judged by admission now: `limit` caps it, and it records the inputs it was given.
     */
    async function bindingStart(
      key: string,
      {
        resource = 'pool',
        limit,
        grants,
      }: { resource?: string; limit?: StartLimit; grants?: string } = {}
    ) {
      const started = receipt();
      await host.store.acceptStartReceipt({
        receipt: { ...started, itemKey: key },
        outcome: 'matched',
        bindings: [
          {
            bindingId: 'build',
            bindingRevision: 'r1',
            hostId: 'host',
            runAsUserId: 'operator',
            resource,
            capacity: 1,
            overlap: 'queue',
            launch: {
              cwd: host.home,
              workflowName: 'build',
              inputs: { goal: 'ship' },
              isolation: { kind: 'in-place' },
            },
            eventInputs: { note: key },
            ...(limit === undefined ? {} : { limit }),
            ...(grants === undefined ? {} : { grants }),
          },
        ],
      });
      return { receiptId: started.id, disposition: await prepare(started.id) };
    }

    /**
     * Prepare binding `build` of receipt `receiptId` on the install's project. A granted start on
     * item `grantedOn` carries what its host reads first: the other starts on the item, in its
     * project, that wait for preparation.
     */
    async function prepare(receiptId: string, grantedOn?: string) {
      const identity = { receiptId, bindingId: 'build', ownerId: crypto.randomUUID() };
      if (!(await host.store.claimStartBindingPreparation(identity)))
        throw new Error('the start was not claimed');
      const { launch } = resourceStartFixtures(host.codebaseId, 'conformance');
      const { waitingOnItem } = await import('../workflows/start-grants');
      return host.store.completeStartBindingPreparation({
        ...identity,
        launch: launch(undefined, { cwd: host.home }),
        ...(grantedOn === undefined
          ? {}
          : { waitingOnItem: await waitingOnItem(host.store, grantedOn, identity) }),
      });
    }

    type StartLimit = { name: string; starts: number; resetOn?: string };
    const ROUNDS: StartLimit = { name: 'rounds', starts: 1 };

    /**
     * A start on item `key` refused at its used start limit, after a first round that ran and
     * completed, so nothing on the item is live: the item is stopped at its limit. Returns the
     * refused receipt and the item's id.
     */
    async function refusedAtLimit(
      key: string,
      { limit = ROUNDS, grants }: { limit?: StartLimit; grants?: string } = {}
    ): Promise<{ refusedId: string; itemId: string }> {
      const first = await bindingStart(key, { limit, grants });
      if (first.disposition?.status !== 'admitted')
        throw new Error('the first round was not admitted');
      const { runId } = first.disposition;
      await host.store.claimPendingWorkflowRun(runId);
      await host.store.completeWorkflowRun(runId, { duration_ms: 1 });
      const refused = await bindingStart(key, { limit, grants });
      if (refused.disposition?.status !== 'refused') throw new Error('the limit did not refuse');
      const itemId = (await host.store.getWorkflowRun(runId))?.item_id ?? '';
      return { refusedId: refused.receiptId, itemId };
    }

    // The operator grants under the name it declares where the surface lets it name itself.
    const grant = (input: Record<string, unknown>, name = 'grant-op') =>
      host.namesOperator
        ? host.callNamed(name, 'triggerRetry', { ...input, grant: true })
        : call('triggerRetry', { ...input, grant: true });
    const granter = async (name = 'grant-op'): Promise<string> => {
      if (host.namesOperator) return name;
      const { installOperatorId } = await import('./operator-identity');
      return installOperatorId(process.env) ?? 'operator';
    };

    test('a granted retry records who granted it and the start as recorded; a replay names that granter', async () => {
      const { refusedId } = await refusedAtLimit(`grant-${crypto.randomUUID()}`);
      const first = await grant({ receipt: refusedId });
      const by = await granter();
      expect(first).toEqual({
        ok: true,
        result: expect.objectContaining({
          retries: refusedId,
          replay: false,
          granted: { limit: 'rounds', by },
        }),
      });
      if (!first.ok) return;
      const { receiptId } = first.result as { receiptId: string };
      const written = (await host.store.getStartReceipt(receiptId))?.bindings[0]?.intent;
      expect(written).toMatchObject({
        grantedBy: by,
        limit: ROUNDS,
        eventInputs: { note: expect.any(String) },
      });
      expect(written?.launch.inputs).toEqual({ goal: 'ship' });
      // Another caller's grant of the same refusal replays the first, and reports its granter.
      expect(await grant({ receipt: refusedId }, 'second-op')).toEqual({
        ok: true,
        result: expect.objectContaining({
          receiptId,
          replay: true,
          granted: { limit: 'rounds', by },
        }),
      });
    });

    test('a refusal and the plain retries refused again after it are granted once', async () => {
      const { refusedId } = await refusedAtLimit(`grant-${crypto.randomUUID()}`);
      const plain = await call('triggerRetry', { receipt: refusedId });
      if (!plain.ok) throw new Error('the plain retry was not written');
      const again = (plain.result as { receiptId: string }).receiptId;
      expect((await prepare(again))?.status).toBe('refused');
      const first = await grant({ receipt: refusedId });
      if (!first.ok) throw new Error(first.refusal.message);
      const { receiptId } = first.result as { receiptId: string };
      expect(await grant({ receipt: again })).toEqual({
        ok: true,
        result: expect.objectContaining({ receiptId, replay: true }),
      });
    });

    /**
     * Grant the refusal `refusedId`, then prepare the granted start as its host would: admission
     * refuses it with a reason containing `blocker`, and it is neither run nor counted. Returns
     * the granted receipt.
     */
    async function grantRefusedAtAdmission(
      refusedId: string,
      itemId: string,
      blocker: string
    ): Promise<string> {
      const granted = await grant({ receipt: refusedId });
      if (!granted.ok) throw new Error(granted.refusal.message);
      const { receiptId } = granted.result as { receiptId: string };
      expect(await prepare(receiptId, itemId)).toEqual({
        status: 'refused',
        reason: expect.stringContaining(blocker),
      });
      expect((await host.store.getStartReceipt(receiptId))?.bindings[0]).toMatchObject({
        status: 'rejected',
        refusal: { reason: 'item_not_stopped' },
        requestStatus: null,
      });
      expect((await host.store.readItemStartLimits(itemId)).limits[0]).toMatchObject({
        granted: 0,
        used: 1,
      });
      return receiptId;
    }

    const stepOn = async (itemId: string, workflow = 'build') =>
      host.store.createWorkflowRun({
        workflow_name: workflow,
        user_message: '',
        codebase_id: host.codebaseId,
        item_key: (await host.store.getItem(itemId))?.key ?? '',
      });

    test('admission refuses a granted start while its item is not stopped on the refusal it retries', async () => {
      // A live step on the item.
      const live = await refusedAtLimit(`grant-${crypto.randomUUID()}`);
      const run = await stepOn(live.itemId);
      await host.store.claimPendingWorkflowRun(run.id);
      await grantRefusedAtAdmission(live.refusedId, live.itemId, `Run ${run.id} on item`);
      await host.store.failWorkflowRun(run.id, 'failed');

      // Another start on the item that waits for preparation, as a hand start held does.
      const waiting = await refusedAtLimit(`grant-${crypto.randomUUID()}`);
      const other = receipt();
      await host.store.acceptStartReceipt({
        receipt: { ...other, itemKey: (await host.store.getItem(waiting.itemId))?.key ?? '' },
        outcome: 'matched',
        bindings: [
          {
            bindingId: 'hand',
            bindingRevision: null,
            hostId: 'elsewhere',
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
      await grantRefusedAtAdmission(waiting.refusedId, waiting.itemId, 'waits for preparation');

      // An end recorded after the grant was written and before its host prepared it.
      const ended = await refusedAtLimit(`grant-${crypto.randomUUID()}`);
      const granted = await grant({ receipt: ended.refusedId });
      if (!granted.ok) throw new Error(granted.refusal.message);
      await host.store.recordItemEnd({
        itemId: ended.itemId,
        key: (await host.store.getItem(ended.itemId))?.key ?? '',
        reason: 'Done here.',
        via: 'cli',
        by: null,
        fromRun: null,
      });
      const { receiptId } = granted.result as { receiptId: string };
      expect(await prepare(receiptId, ended.itemId)).toEqual({
        status: 'refused',
        reason: expect.stringContaining('is ended'),
      });
      expect(await host.store.getHoldingItemEnd(ended.itemId)).toMatchObject({
        reason: 'Done here.',
      });
    });

    test('a grant answers only its refused start, and a refused grant is spent', async () => {
      // Another start of the refusal's chain already started: a plain retry, after the limit reset.
      const reset = await refusedAtLimit(`grant-${crypto.randomUUID()}`, {
        limit: { ...ROUNDS, resetOn: 'review' },
      });
      const review = await stepOn(reset.itemId, 'review');
      await host.store.claimPendingWorkflowRun(review.id);
      await host.store.completeWorkflowRun(review.id, { duration_ms: 1 });
      const plain = await call('triggerRetry', { receipt: reset.refusedId });
      if (!plain.ok) throw new Error('the plain retry was not written');
      const plainId = (plain.result as { receiptId: string }).receiptId;
      const restarted = await prepare(plainId);
      if (restarted?.status !== 'admitted') throw new Error('the plain retry was not admitted');
      await host.store.claimPendingWorkflowRun(restarted.runId);
      await host.store.completeWorkflowRun(restarted.runId, { duration_ms: 1 });
      const granted = await grant({ receipt: reset.refusedId });
      if (!granted.ok) throw new Error(granted.refusal.message);
      const grantedId = (granted.result as { receiptId: string }).receiptId;
      expect(await prepare(grantedId, reset.itemId)).toEqual({
        status: 'refused',
        reason: expect.stringContaining(`already started, as receipt ${plainId}`),
      });

      // A plain retry of a grant refused at admission carries no grant: the limit refuses it.
      const live = await refusedAtLimit(`grant-${crypto.randomUUID()}`);
      const run = await stepOn(live.itemId);
      await host.store.claimPendingWorkflowRun(run.id);
      const spentId = await grantRefusedAtAdmission(
        live.refusedId,
        live.itemId,
        `Run ${run.id} on item`
      );
      await host.store.completeWorkflowRun(run.id, { duration_ms: 1 });
      // Granting the refusal again, now that it is stopped, replays the refused grant.
      expect(await grant({ receipt: live.refusedId })).toMatchObject({
        ok: false,
        refusal: { code: 'refused_again', receiptId: spentId, replay: true },
      });
      const again = await call('triggerRetry', { receipt: spentId });
      if (!again.ok) throw new Error('the plain retry was not written');
      const againId = (again.result as { receiptId: string }).receiptId;
      expect((await host.store.getStartReceipt(againId))?.bindings[0]?.intent?.grantedBy).toBe(
        undefined
      );
      expect(await prepare(againId)).toEqual({
        status: 'refused',
        reason: expect.stringContaining("Start limit 'rounds' reached"),
      });
    });

    test("a grant counts the refused limit only, and waits on its own project's starts only", async () => {
      // A start recorded with `grants` and no settlement, as an old `trigger fire` wrote it.
      const fired = await refusedAtLimit(`grant-${crypto.randomUUID()}`, { grants: 'other' });
      const itemKey = (await host.store.getItem(fired.itemId))?.key ?? '';
      // A start of the same item key in another project waits for preparation.
      const { createCodebase } = await import('../db/codebases');
      const elsewhere = join(host.home, `elsewhere-${crypto.randomUUID()}`);
      await mkdir(elsewhere);
      await createCodebase({ name: `elsewhere-${crypto.randomUUID()}`, default_cwd: elsewhere });
      await host.store.acceptStartReceipt({
        receipt: { ...receipt(), itemKey },
        outcome: 'matched',
        bindings: [
          {
            bindingId: 'hand',
            bindingRevision: null,
            hostId: 'elsewhere',
            runAsUserId: 'operator',
            resource: 'pool',
            capacity: 1,
            overlap: 'queue',
            launch: {
              cwd: elsewhere,
              workflowName: 'build',
              inputs: {},
              isolation: { kind: 'in-place' },
            },
          },
        ],
      });
      const granted = await grant({ receipt: fired.refusedId });
      if (!granted.ok) throw new Error(granted.refusal.message);
      const grantedId = (granted.result as { receiptId: string }).receiptId;
      expect(
        (await host.store.getStartReceipt(grantedId))?.bindings[0]?.intent?.grants
      ).toBeUndefined();
      const admitted = await prepare(grantedId, fired.itemId);
      if (admitted?.status !== 'admitted') throw new Error('the grant was not admitted');
      await host.store.failWorkflowRun(admitted.runId, 'failed');
      const { limits } = await host.store.readItemStartLimits(fired.itemId);
      expect(limits.map(({ name, granted }) => ({ name, granted }))).toEqual([
        { name: 'rounds', granted: 1 },
      ]);
    });

    // Who may grant is fixed here, not read from the declaration: only the operator or an admin.
    if (host.signsIn)
      test('a signed-in member may not grant and nothing is written; a signed-in admin grants as itself', async () => {
        const { signedIn } = await import('./operator-permissions.conformance');
        const { refusedId } = await refusedAtLimit(`grant-${crypto.randomUUID()}`);
        expect(
          await host.callAs(await signedIn(host, 'member'), 'triggerRetry', {
            receipt: refusedId,
            grant: true,
          })
        ).toEqual(refused('not_permitted'));
        // A signed-in admin grants it: nothing was written before, and the admin is the granter.
        const admin = await signedIn(host, 'admin');
        const user = await host.users.findUserByPlatformIdentity('web', admin);
        expect(
          await host.callAs(admin, 'triggerRetry', { receipt: refusedId, grant: true })
        ).toEqual({
          ok: true,
          result: expect.objectContaining({
            replay: false,
            granted: { limit: 'rounds', by: user?.id },
          }),
        });
      });

    /** A launch on the install's project whose captured source is a real directory. */
    async function launchWithSource(): Promise<{ launch: PreparedWorkflowLaunch; root: string }> {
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
      expect(await call('triggerWithdraw', { request: admitted })).toEqual({
        ok: false,
        refusal: { code: 'not_queued', message: expect.any(String) },
      });
      expect(existsSync(first.root)).toBe(true);
      expect(await call('triggerWithdraw', { request: queued })).toEqual({
        ok: true,
        result: { requestId: queued, source: 'released' },
      });
      expect((await host.store.getResourceStartRequest(queued))?.status).toBe('withdrawn');
      expect(existsSync(second.root)).toBe(false);
      // Withdrawn, it is no longer queued.
      expect(await call('triggerWithdraw', { request: queued })).toMatchObject({
        ok: false,
        refusal: { code: 'not_queued' },
      });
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
      const input = { receipt: fired.id, binding: 'build', owner: 'stopped-owner' };
      expect(await call('triggerRecoverPreparation', input)).toMatchObject({
        ok: false,
        refusal: { code: 'input_invalid' },
      });
      expect(
        await call('triggerRecoverPreparation', { ...input, owner: 'other', yes: true })
      ).toEqual({ ok: false, refusal: { code: 'owner_changed', message: expect.any(String) } });
      expect(await host.store.getStartReceipt(fired.id)).toEqual(claimed);
      expect(await call('triggerRecoverPreparation', { ...input, yes: true })).toEqual({
        ok: true,
        result: { receiptId: fired.id, bindingId: 'build' },
      });
      // Pending again, so the next preparer claims it.
      expect(
        await host.store.claimStartBindingPreparation({ ...identity, ownerId: 'next-owner' })
      ).toBe(true);
    });
  });
}
