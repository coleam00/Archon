/**
 * The item end operation's conformance fixtures: every surface (core called directly, the CLI,
 * HTTP) runs them through its own transport, from `runOperatorConformance`, and must return the
 * same result, or the same refusal, for the same input. An end records who ends it when the
 * caller is named, so a case that records one runs where the operator can name itself
 * (`callNamed`) or an admin can sign in (`callAs`). Who may end an item is the table's admin check, proven for every admin
 * entry by `operator-permissions.conformance`. That a refused start shows again once the item
 * reopens is `refusedStartItems`' unit test: a step that opens the item here also clears it.
 */
import { describe, expect, test } from 'bun:test';
import { refusedStartRef } from '@archon/workflows/attention-item-refs';
import {
  CONFORMANCE_OPERATOR,
  type ConformanceHost,
  type SurfaceOutcome,
} from './operation.conformance';

export function itemEndConformance(host: ConformanceHost): void {
  describe('item end operation', () => {
    const refused = (code: string, fields: object = {}) => ({
      ok: false as const,
      refusal: expect.objectContaining({ code, message: expect.stringMatching(/\S/), ...fields }),
    });
    const projectKey = async (): Promise<string> => {
      const { getCodebase } = await import('../db/codebases');
      const { projectRefForCodebase } = await import('./attention-queue');
      const codebase = await getCodebase(host.codebaseId);
      if (codebase === null) throw new Error('The conformance project is not registered.');
      return projectRefForCodebase(codebase).key;
    };
    /** A failed step on item `key` of the conformance project: nothing on it is live. */
    async function failedStep(key: string): Promise<string> {
      const run = await host.store.createWorkflowRun({
        workflow_name: 'build',
        user_message: '',
        codebase_id: host.codebaseId,
        item_key: key,
      });
      await host.store.failWorkflowRun(run.id, 'failed');
      return run.item_id ?? '';
    }
    /**
     * A step on item `key` of the conformance project that completed recording no stop, as a
     * binary from before stops were recorded did: nothing on it is live and attention lists no
     * stop of it, so a refused start on it is its own entry rather than on that stop.
     */
    async function quietStep(key: string): Promise<string> {
      const run = await host.store.createWorkflowRun({
        workflow_name: 'build',
        user_message: '',
        codebase_id: host.codebaseId,
        item_key: key,
      });
      await host.store.claimPendingWorkflowRun(run.id);
      await host.store.completeWorkflowRun(run.id, { duration_ms: 1 });
      return run.item_id ?? '';
    }
    /** A binding start on item `key`, refused in preparation; its attention ref. */
    async function refusedStart(key: string): Promise<string> {
      const id = crypto.randomUUID();
      await host.store.acceptStartReceipt({
        receipt: {
          id,
          sourceInstanceId: 'fire',
          deliveryId: id,
          contentDigest: id,
          receivedAt: new Date().toISOString(),
          occurredAt: null,
          sourceActor: null,
          itemKey: key,
        },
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
      const identity = { receiptId: id, bindingId: 'build', ownerId: crypto.randomUUID() };
      if (!(await host.store.claimStartBindingPreparation(identity)))
        throw new Error('the start was not claimed');
      await host.store.failStartBindingPreparation({
        ...identity,
        error: 'launch_preparation_failed',
        retryable: false,
        refusal: 'no_default_provider',
      });
      return refusedStartRef(id, 'build');
    }
    /** The refs open in attention now, read through the surface. */
    async function openRefs(): Promise<string[]> {
      const outcome = await host.call('attentionFeed', {});
      if (!outcome.ok) throw new Error(outcome.refusal.message);
      return (outcome.result as { open: string[] }).open;
    }

    test('an end by the operator unnamed holds and records the install operator', async () => {
      const by = { declared: CONFORMANCE_OPERATOR };
      const itemId = await failedStep('end-nobody');
      expect(
        await host.call('itemEnd', {
          project: 'conformance',
          item: 'end-nobody',
          reason: 'Nothing more.',
        })
      ).toMatchObject({ ok: true, result: { end: { by } } });
      expect(await host.store.getHoldingItemEnd(itemId)).toMatchObject({ by });
    });

    // Where the operator can name itself, it ends as that name; else an admin signs in.
    const named: ((input: Record<string, unknown>) => Promise<SurfaceOutcome>) | undefined =
      host.namesOperator
        ? input => host.callNamed('ops', 'itemEnd', input)
        : host.signsIn
          ? async input => {
              const { signedIn } = await import('./operator-permissions.conformance');
              return host.callAs(await signedIn(host, 'admin'), 'itemEnd', input);
            }
          : undefined;
    if (named === undefined) return;
    const end = named;

    test("an end holds, and takes the item's refused starts out of attention, not another item's", async () => {
      const key = await projectKey();
      const itemId = await quietStep('end-refused');
      await quietStep('end-other');
      const ref = await refusedStart('end-refused');
      const other = await refusedStart('end-other');
      expect(await openRefs()).toEqual(expect.arrayContaining([ref, other]));

      const outcome = await end({
        project: 'conformance',
        item: 'end-refused',
        reason: 'A duplicate of end-other.',
      });
      expect(outcome).toEqual({
        ok: true,
        result: {
          end: expect.objectContaining({
            kind: 'ended',
            reason: 'A duplicate of end-other.',
            by: host.namesOperator ? { declared: 'ops' } : expect.anything(),
          }),
          item: { projectKey: key, key: 'end-refused' },
          refusedStarts: [expect.objectContaining({ ref, bindingId: 'build', workflow: 'build' })],
        },
      });
      expect(await host.store.getHoldingItemEnd(itemId)).toMatchObject({
        reason: 'A duplicate of end-other.',
      });
      const open = await openRefs();
      expect(open).not.toContain(ref);
      expect(open).toContain(other);
    });

    test('an unknown project or key, a blank reason and a live step are refused', async () => {
      const input = { project: 'conformance', item: 'end-live', reason: 'Done.' };
      expect(await end({ ...input, project: 'no-such-project' })).toEqual(
        refused('unknown_project')
      );
      expect(await end(input)).toEqual(refused('unknown_item'));
      const run = await host.store.createWorkflowRun({
        workflow_name: 'build',
        user_message: '',
        codebase_id: host.codebaseId,
        item_key: 'end-live',
      });
      expect(await end({ ...input, reason: '  ' })).toEqual(refused('input_invalid'));
      await host.store.claimPendingWorkflowRun(run.id);
      try {
        expect(await end(input)).toEqual(
          refused('item_active', { blocker: { kind: 'run', runId: run.id, status: 'running' } })
        );
        expect(await host.store.getHoldingItemEnd(run.item_id ?? '')).toBeNull();
      } finally {
        await host.store.failWorkflowRun(run.id, 'failed');
      }
    });

    // Who may end an item is fixed here, not read from the declaration: an item has no
    // starter, so the operator's side or an admin.
    if (host.signsIn)
      test('a signed-in member may not end an item, and nothing is written', async () => {
        const { signedIn } = await import('./operator-permissions.conformance');
        const itemId = await failedStep('end-member');
        expect(
          await host.callAs(await signedIn(host, 'member'), 'itemEnd', {
            project: 'conformance',
            item: 'end-member',
            reason: 'Ended by a member.',
          })
        ).toEqual(refused('not_permitted'));
        expect(await host.store.getHoldingItemEnd(itemId)).toBeNull();
      });
  });
}
