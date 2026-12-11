/**
 * The hold operations' conformance fixtures: every surface (core called directly, the CLI,
 * HTTP) runs them through its own transport, from `runOperatorConformance`, and must return
 * the same result, or the same refusal, for the same input. Every surface acts as the
 * operator, so `not_permitted` is proven where a caller can be someone else: the server's
 * route test.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { realpath } from 'node:fs/promises';
import type { HoldScope, HoldTarget } from '@archon/workflows/schemas/hold';
import type { HoldRefusal } from './hold-operations';
import type { ConformanceHost, SurfaceOutcome } from './operation.conformance';

/** The target that names a scope again, to lift what a fixture left. */
function targetOf(scope: HoldScope): HoldTarget {
  if (scope.scope === 'item')
    return { scope: 'item', projectKey: scope.item.projectKey, key: scope.item.key };
  return scope;
}

/** The hold operations' fixtures, over the install `host` opens. */
export function holdConformance(host: ConformanceHost): void {
  describe('hold operations', () => {
    const { call } = host;

    // The install is shared with every other fixture: nothing a hold fixture sets outlives it.
    afterEach(async () => {
      const { holds, allows } = await host.store.listHolds();
      for (const allow of allows) await host.store.liftHold(targetOf(allow.target));
      for (const hold of holds) await host.store.liftHold(targetOf(hold.target));
    });

    // The message is prose for whoever reads it, so only its presence is compared.
    const refused = (code: HoldRefusal['code']): SurfaceOutcome => ({
      ok: false,
      refusal: { code, message: expect.any(String) } as HoldRefusal,
    });

    /** A hold as a result carries it; `setBy` names the surface, so only its presence is compared. */
    const held = (target: object, reason: string | null = null) => ({
      id: expect.any(String),
      target,
      setBy: expect.any(String),
      setAt: expect.any(String),
      reason,
    });

    /** The conformance project's key, as a hold on it names it. */
    async function projectKey(): Promise<string> {
      const set = await call('hold-set', { project: 'conformance' });
      if (!set.ok) throw new Error(`the project hold was refused: ${set.refusal.code}`);
      const { hold } = set.result as { hold: { target: { projectKey: string } } };
      await call('hold-lift', { project: 'conformance' });
      return hold.target.projectKey;
    }

    /** A trigger start on host `hostId`, in the conformance project, waiting to be prepared. */
    async function waitingStart(hostId: string): Promise<string> {
      const receiptId = crypto.randomUUID();
      await host.store.acceptStartReceipt({
        receipt: {
          id: receiptId,
          sourceInstanceId: 'hold-conformance',
          deliveryId: null,
          contentDigest: receiptId,
          receivedAt: new Date().toISOString(),
          occurredAt: null,
          sourceActor: null,
        },
        outcome: 'matched',
        bindings: [
          {
            bindingId: 'held',
            bindingRevision: null,
            hostId,
            runAsUserId: 'operator',
            resource: 'hold-conformance',
            capacity: 1,
            overlap: 'queue',
            launch: {
              cwd: await realpath(host.home),
              workflowName: 'held',
              inputs: {},
              isolation: { kind: 'in-place' },
            },
          },
        ],
      });
      return receiptId;
    }

    test('the install hold is set once, listed, and lifted', async () => {
      const install = held({ scope: 'install' }, 'maintenance');
      expect(await call('hold-set', { reason: 'maintenance' })).toEqual({
        ok: true,
        result: { hold: install, alreadySet: false },
      });
      expect(await call('hold-set', {})).toEqual({
        ok: true,
        result: { hold: install, alreadySet: true },
      });
      expect(await call('hold-list', {})).toEqual({
        ok: true,
        result: { holds: [install], allows: [] },
      });
      expect(await call('hold-lift', {})).toEqual({
        ok: true,
        result: {
          lifted: 'hold',
          hold: install,
          allows: [],
          stillHeld: [],
          waitingHosts: expect.any(Array),
        },
      });
      expect(await call('hold-lift', {})).toEqual(refused('nothing_to_lift'));
      expect(await call('hold-list', {})).toEqual({ ok: true, result: { holds: [], allows: [] } });
    });

    test('a project is named by its name, its id or its project key', async () => {
      const key = await projectKey();
      const project = held({ scope: 'project', projectKey: key });
      expect(await call('hold-set', { project: 'conformance' })).toEqual({
        ok: true,
        result: { hold: project, alreadySet: false },
      });
      expect(await call('hold-set', { project: host.codebaseId })).toEqual({
        ok: true,
        result: { hold: project, alreadySet: true },
      });
      expect(await call('hold-lift', { project: key })).toMatchObject({
        ok: true,
        result: { lifted: 'hold', hold: { target: { scope: 'project', projectKey: key } } },
      });
    });

    test('an item is held in its project before its work arrives, and lifted', async () => {
      const key = await projectKey();
      const item = held({
        scope: 'item',
        item: expect.objectContaining({ projectKey: key, key: 'hold-item' }),
      });
      expect(await call('hold-set', { project: 'conformance', item: 'hold-item' })).toEqual({
        ok: true,
        result: { hold: item, alreadySet: false },
      });
      expect(await call('hold-lift', { project: 'conformance', item: 'hold-item' })).toMatchObject({
        ok: true,
        result: { lifted: 'hold', hold: { target: { scope: 'item' } } },
      });
    });

    test('an item allowed through its project hold opens its start; the rest stays held', async () => {
      const key = await projectKey();
      const hostId = `hold-conformance-${crypto.randomUUID()}`;
      const onProject = await call('hold-set', { project: 'conformance' });
      if (!onProject.ok) throw new Error('the project hold was refused');
      const projectHold = (onProject.result as { hold: object }).hold;
      expect(await call('hold-set', {})).toMatchObject({ ok: true });
      const receiptId = await waitingStart(hostId);

      // The install hold goes; the project hold still keeps the start.
      expect(await call('hold-lift', {})).toEqual({
        ok: true,
        result: {
          lifted: 'hold',
          hold: held({ scope: 'install' }),
          allows: [],
          stillHeld: [
            expect.objectContaining({ kind: 'trigger', receiptId, holds: [projectHold] }),
          ],
          waitingHosts: expect.not.arrayContaining([hostId]),
        },
      });

      const allow = {
        target: { scope: 'item', item: expect.objectContaining({ projectKey: key, key: 'a' }) },
        setBy: expect.any(String),
        setAt: expect.any(String),
        reason: null,
        excepts: projectHold,
      };
      expect(await call('hold-allow', { project: 'conformance', item: 'a' })).toEqual({
        ok: true,
        result: {
          allows: [allow],
          alreadySet: false,
          stillHeld: [],
          waitingHosts: expect.any(Array),
        },
      });
      expect(await call('hold-allow', { project: 'conformance', item: 'a' })).toMatchObject({
        ok: true,
        result: { alreadySet: true },
      });
      expect(await call('hold-set', { project: 'conformance', item: 'a' })).toEqual(
        refused('allowed')
      );
      expect(await call('hold-allow', { project: 'conformance' })).toEqual(refused('held'));
      expect(await call('hold-list', {})).toEqual({
        ok: true,
        result: { holds: [projectHold], allows: [allow] },
      });
      expect(await call('hold-lift', { project: 'conformance', item: 'a' })).toEqual({
        ok: true,
        result: {
          lifted: 'allow',
          allows: [allow],
          stillHeld: [],
          waitingHosts: expect.any(Array),
        },
      });

      // The last hold that kept the start goes: its host has a start waiting.
      expect(await call('hold-lift', { project: 'conformance' })).toEqual({
        ok: true,
        result: {
          lifted: 'hold',
          hold: projectHold,
          allows: [],
          stillHeld: [],
          waitingHosts: expect.arrayContaining([hostId]),
        },
      });
    });

    test('an allow with no broader hold, or a lift of nothing, is refused', async () => {
      expect(await call('hold-allow', { project: 'conformance', item: 'free' })).toEqual(
        refused('not_held')
      );
      expect(await call('hold-lift', { project: 'conformance' })).toEqual(
        refused('nothing_to_lift')
      );
    });

    test('a project nothing registered names is refused', async () => {
      expect(await call('hold-set', { project: 'no-such-project' })).toEqual(
        refused('unknown_project')
      );
      expect(await call('hold-lift', { project: 'no-such-project', item: 'x' })).toEqual(
        refused('unknown_project')
      );
    });

    test('an input that does not fit is refused before anything is written', async () => {
      expect(await call('hold-set', { item: 'orphan' })).toEqual(refused('input_invalid'));
      expect(await call('hold-lift', { item: 'orphan' })).toEqual(refused('input_invalid'));
      expect(await call('hold-allow', {})).toEqual(refused('input_invalid'));
      expect(await call('hold-set', { scope: 'install' })).toEqual(refused('input_invalid'));
      expect(await call('hold-list', {})).toEqual({ ok: true, result: { holds: [], allows: [] } });
    });
  });
}
