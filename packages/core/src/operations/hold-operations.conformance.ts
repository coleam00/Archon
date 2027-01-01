/**
 * The hold operations' conformance fixtures: every surface (core called directly, the CLI,
 * HTTP) runs them through its own transport, from `runOperatorConformance`, and must return
 * the same result, or the same refusal, for the same input. Who may write a hold is the
 * table's to check, from its declaration (`operator-permissions.conformance`).
 */
import { join } from 'node:path';
import { afterEach, describe, expect, test } from 'bun:test';
import { NOT_A_PULL_REQUEST, type PullRequestAnswer } from '@archon/workflows/pull-request-read';
import type { HoldScope, HoldTarget } from '@archon/workflows/schemas/hold';
import type { HoldRefusal } from './hold-operations';
import type { ConformanceHost, SurfaceOutcome } from './operation.conformance';

/** The target that names a scope again, to withdraw what a fixture left. */
function targetOf(scope: HoldScope): HoldTarget {
  if (scope.scope === 'item')
    return { scope: 'item', projectKey: scope.item.projectKey, key: scope.item.key };
  return scope;
}

/** The forge every surface's fixtures read: a pull request stands as the end of its URL says. */
export function conformancePullRequest(url: string): PullRequestAnswer {
  const [, kind, state] = /^https:\/\/git\.example\.test\/acme\/app\/(\w+)\/(\w+)$/.exec(url) ?? [];
  if (kind !== 'pull')
    return { failure: { kind: NOT_A_PULL_REQUEST, message: 'the URL names no pull request' } };
  if (state === 'unreadable') return { failure: { kind: 'no_credential', message: 'no token' } };
  if (state === 'closed') return { state, url };
  if (state !== 'merged') return { state: 'open', url };
  const at = '2026-01-01T00:00:00.000Z';
  return { state, url, merge: { change: url, commit: '0'.repeat(40), at, branch: 'main' } };
}

/** The hold operations' fixtures, over the install `host` opens. */
export function holdConformance(host: ConformanceHost): void {
  describe('hold operations', () => {
    const { call } = host;

    // The install is shared with every other fixture: nothing a hold fixture sets outlives it.
    afterEach(async () => {
      const { holds, allows } = await host.store.listHolds();
      for (const allow of allows) await host.store.withdrawHold(targetOf(allow.target));
      // A condition goes only by its set id; every hold this suite sets has one.
      for (const { target, setId } of holds)
        await host.store.withdrawHold(targetOf(target), { setId: String(setId) });
    });

    // The message is prose for whoever reads it, so only its presence is compared.
    const refused = (code: HoldRefusal['code'], fields: object = {}): SurfaceOutcome => ({
      ok: false,
      refusal: { code, message: expect.any(String), ...fields } as HoldRefusal,
    });

    /** A hold as a result carries it; `setBy` names the surface, so only its presence is compared. */
    const held = (target: object, reason: string | null = null) => ({
      id: expect.any(String),
      target,
      setBy: expect.any(String),
      setAt: expect.any(String),
      reason,
      setId: expect.any(String),
      until: null,
    });

    /** The conformance project's key, as a hold on it names it. */
    async function projectKey(): Promise<string> {
      const set = await call('holdSet', { project: 'conformance' });
      if (!set.ok) throw new Error(`the project hold was refused: ${set.refusal.code}`);
      const { hold } = set.result as { hold: { target: { projectKey: string } } };
      await call('holdWithdraw', { project: 'conformance' });
      return hold.target.projectKey;
    }

    /**
     * A trigger start on host `hostId`, in the conformance project and on `itemKey` when it
     * names one, waiting to be prepared.
     */
    async function waitingStart(
      hostId: string,
      itemKey?: string,
      runAsUserId = 'operator'
    ): Promise<string> {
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
          ...(itemKey === undefined ? {} : { itemKey }),
        },
        outcome: 'matched',
        bindings: [
          {
            bindingId: 'held',
            bindingRevision: null,
            hostId,
            runAsUserId,
            resource: 'hold-conformance',
            capacity: 1,
            overlap: 'queue',
            launch: {
              cwd: host.home,
              workflowName: 'held',
              inputs: {},
              isolation: { kind: 'in-place' },
            },
          },
        ],
      });
      return receiptId;
    }

    test('the install hold is set once, listed, and withdrawn', async () => {
      const install = held({ scope: 'install' }, 'maintenance');
      expect(await call('holdSet', { install: true, reason: 'maintenance' })).toEqual({
        ok: true,
        result: { hold: install, alreadySet: false },
      });
      expect(await call('holdSet', { install: true })).toEqual({
        ok: true,
        result: { hold: install, alreadySet: true },
      });
      expect(await call('holdList', {})).toEqual({
        ok: true,
        result: { holds: [install], allows: [] },
      });
      expect(await call('holdWithdraw', { install: true })).toEqual({
        ok: true,
        result: {
          withdrawn: 'hold',
          hold: install,
          setByOther: false,
          allows: [],
          stillHeld: [],
          waitingHosts: expect.any(Array),
          drainedHosts: [host.hostId],
          refusedStarts: [],
          retryingStarts: [],
          failures: [],
          undrainedHosts: expect.not.arrayContaining([host.hostId]),
        },
      });
      expect(await call('holdWithdraw', { install: true })).toEqual(refused('nothing_to_withdraw'));
      expect(await call('holdList', {})).toEqual({ ok: true, result: { holds: [], allows: [] } });
    });

    test('a withdrawal that names the set id hold list shows withdraws the hold only while it is that set', async () => {
      const set = await call('holdSet', { install: true, reason: 'maintenance' });
      if (!set.ok) throw new Error(`the install hold was refused: ${set.refusal.code}`);
      const { setId } = (set.result as { hold: { setId: string } }).hold;
      expect(await call('holdSet', { install: true })).toMatchObject({
        ok: true,
        result: { alreadySet: true, hold: { setId } },
      });
      expect(await call('holdList', {})).toMatchObject({
        ok: true,
        result: { holds: [{ target: { scope: 'install' }, setId }] },
      });

      expect(await call('holdWithdraw', { install: true, setId: `${setId}-other` })).toEqual(
        refused('nothing_to_withdraw')
      );
      expect(await call('holdList', {})).toMatchObject({
        ok: true,
        result: { holds: [{ target: { scope: 'install' } }] },
      });
      expect(await call('holdWithdraw', { install: true, setId })).toMatchObject({
        ok: true,
        result: { withdrawn: 'hold', hold: { target: { scope: 'install' } }, setByOther: false },
      });
    });

    test('a project is named by its name, its id or its project key', async () => {
      const key = await projectKey();
      const project = held({
        scope: 'project',
        projectKey: key,
        project: { id: host.codebaseId, name: 'conformance' },
      });
      expect(await call('holdSet', { project: 'conformance' })).toEqual({
        ok: true,
        result: { hold: project, alreadySet: false },
      });
      expect(await call('holdSet', { project: host.codebaseId })).toEqual({
        ok: true,
        result: { hold: project, alreadySet: true },
      });
      expect(await call('holdWithdraw', { project: key })).toMatchObject({
        ok: true,
        result: { withdrawn: 'hold', hold: { target: { scope: 'project', projectKey: key } } },
      });
    });

    test('an item is held before its work arrives, keeps a start on it, and is withdrawn', async () => {
      const key = await projectKey();
      const hostId = `hold-conformance-${crypto.randomUUID()}`;
      const item = held({
        scope: 'item',
        item: expect.objectContaining({ projectKey: key, key: 'hold-item' }),
        project: { id: host.codebaseId, name: 'conformance' },
      });
      const set = await call('holdSet', { project: 'conformance', item: 'hold-item' });
      expect(set).toEqual({
        ok: true,
        result: { hold: item, alreadySet: false },
      });
      const itemHold = (set as { result: { hold: { id: string } } }).result.hold;

      // A new start on the item is kept by the item hold, and by nothing else.
      const receiptId = await waitingStart(hostId, 'hold-item');
      const start = (await host.store.listHeldStarts()).find(
        entry => entry.kind === 'trigger' && entry.receiptId === receiptId
      );
      expect(start?.holds.map(hold => hold.id)).toEqual([itemHold.id]);
      expect(
        (await host.store.holdsKeeping({ projectKey: key, itemKey: 'hold-item' })).map(
          hold => hold.id
        )
      ).toEqual([itemHold.id]);

      expect(await call('holdWithdraw', { project: 'conformance', item: 'hold-item' })).toEqual({
        ok: true,
        result: {
          withdrawn: 'hold',
          hold: item,
          setByOther: false,
          allows: [],
          stillHeld: [],
          waitingHosts: expect.arrayContaining([hostId]),
          drainedHosts: [host.hostId],
          refusedStarts: [],
          retryingStarts: [],
          failures: [],
          undrainedHosts: expect.not.arrayContaining([host.hostId]),
        },
      });
      expect(await host.store.holdsKeeping({ projectKey: key, itemKey: 'hold-item' })).toEqual([]);
    });

    test('a project is allowed through the install hold', async () => {
      const key = await projectKey();
      const install = await call('holdSet', { install: true });
      if (!install.ok) throw new Error('the install hold was refused');
      const installHold = (install.result as { hold: object }).hold;
      expect(await call('holdAllow', { project: 'conformance' })).toEqual({
        ok: true,
        result: {
          allows: [
            {
              target: {
                scope: 'project',
                projectKey: key,
                project: { id: host.codebaseId, name: 'conformance' },
              },
              setBy: expect.any(String),
              setAt: expect.any(String),
              reason: null,
              excepts: installHold,
            },
          ],
          alreadySet: false,
          stillHeld: [],
          waitingHosts: expect.any(Array),
          drainedHosts: [host.hostId],
          refusedStarts: [],
          retryingStarts: [],
          failures: [],
          undrainedHosts: expect.not.arrayContaining([host.hostId]),
        },
      });
      expect(await host.store.holdsKeeping({ projectKey: key })).toEqual([]);
    });

    test('an item allowed through its project hold opens its start; the rest stays held', async () => {
      const key = await projectKey();
      const hostId = `hold-conformance-${crypto.randomUUID()}`;
      const onProject = await call('holdSet', { project: 'conformance' });
      if (!onProject.ok) throw new Error('the project hold was refused');
      const projectHold = (onProject.result as { hold: object }).hold;
      expect(await call('holdSet', { install: true })).toMatchObject({ ok: true });
      const receiptId = await waitingStart(hostId);

      // The install hold goes; the project hold still keeps the start.
      expect(await call('holdWithdraw', { install: true })).toEqual({
        ok: true,
        result: {
          withdrawn: 'hold',
          hold: held({ scope: 'install' }),
          setByOther: false,
          allows: [],
          stillHeld: expect.arrayContaining([
            expect.objectContaining({ kind: 'trigger', receiptId, holds: [projectHold] }),
          ]),
          waitingHosts: expect.not.arrayContaining([hostId]),
          drainedHosts: [host.hostId],
          refusedStarts: [],
          retryingStarts: [],
          failures: [],
          undrainedHosts: expect.not.arrayContaining([host.hostId]),
        },
      });

      const allow = {
        target: {
          scope: 'item',
          item: expect.objectContaining({ projectKey: key, key: 'a' }),
          project: { id: host.codebaseId, name: 'conformance' },
        },
        setBy: expect.any(String),
        setAt: expect.any(String),
        reason: null,
        excepts: projectHold,
      };
      expect(await call('holdAllow', { project: 'conformance', item: 'a' })).toEqual({
        ok: true,
        result: {
          allows: [allow],
          alreadySet: false,
          stillHeld: [],
          waitingHosts: expect.any(Array),
          drainedHosts: [host.hostId],
          refusedStarts: [],
          retryingStarts: [],
          failures: [],
          undrainedHosts: expect.not.arrayContaining([host.hostId]),
        },
      });
      expect(await call('holdAllow', { project: 'conformance', item: 'a' })).toMatchObject({
        ok: true,
        result: { alreadySet: true },
      });
      expect(await call('holdSet', { project: 'conformance', item: 'a' })).toEqual(
        refused('allowed')
      );
      expect(await call('holdAllow', { project: 'conformance' })).toEqual(refused('held'));
      expect(await call('holdList', {})).toEqual({
        ok: true,
        result: { holds: [projectHold], allows: [allow] },
      });
      expect(await call('holdWithdraw', { project: 'conformance', item: 'a' })).toEqual({
        ok: true,
        result: {
          withdrawn: 'allow',
          allows: [allow],
          stillHeld: [],
          waitingHosts: expect.any(Array),
          drainedHosts: [host.hostId],
          refusedStarts: [],
          retryingStarts: [],
          failures: [],
          undrainedHosts: expect.not.arrayContaining([host.hostId]),
        },
      });

      // The last hold that kept the start goes: its host has a start waiting.
      expect(await call('holdWithdraw', { project: 'conformance' })).toEqual({
        ok: true,
        result: {
          withdrawn: 'hold',
          hold: projectHold,
          setByOther: false,
          allows: [],
          stillHeld: [],
          waitingHosts: expect.arrayContaining([hostId]),
          drainedHosts: [host.hostId],
          refusedStarts: [],
          retryingStarts: [],
          failures: [],
          undrainedHosts: expect.not.arrayContaining([host.hostId]),
        },
      });
    });

    test('a withdrawal drains the install host, so a start the hold kept starts at once', async () => {
      const resource = `hold-drain-${crypto.randomUUID()}`;
      /** A start on `resource` the install host drains, declaring capacity 1. */
      const admit = async (status: 'admitted' | 'queued') => {
        const id = crypto.randomUUID();
        expect(
          await host.store.admitResourceStart({
            resource,
            capacity: 1,
            hostId: host.hostId,
            overlap: 'queue',
            launch: {
              version: 2,
              run: {
                id,
                workflow_name: 'build',
                codebase_id: host.codebaseId,
                user_message: '',
                metadata: {},
              },
              execution: {
                cwd: join(host.home, id),
                conversationId: 'conformance',
                isolation: { kind: 'in-place' },
              },
            },
          })
        ).toMatchObject({ status });
        return id;
      };
      await admit('admitted');
      const waiter = await admit('queued');
      await call('holdSet', { install: true });
      // A raised limit fits the waiter, but its drain leaves it: the hold keeps it.
      expect(await call('capacitySet', { resource, limit: 2 })).toMatchObject({ ok: true });
      const queued = async () =>
        (await host.store.listResourceSlots({ resources: [resource] }))[0]?.queued ?? [];
      expect(await queued()).toEqual([]);
      expect(await host.store.listHeldStarts()).toEqual(
        expect.arrayContaining([expect.objectContaining({ kind: 'queued', resource })])
      );

      expect(await call('holdWithdraw', { install: true })).toMatchObject({
        ok: true,
        result: {
          waitingHosts: expect.arrayContaining([host.hostId]),
          drainedHosts: [host.hostId],
          refusedStarts: [],
          retryingStarts: [],
          failures: [],
          undrainedHosts: expect.not.arrayContaining([host.hostId]),
        },
      });
      // The withdrawal's drain admitted it: it holds the second slot.
      const [slot] = await host.store.listResourceSlots({ resources: [resource] });
      expect(slot?.holders.map(holder => holder.runId)).toContain(waiter);
    });

    test('an allow with no broader hold, or a withdrawal of nothing, is refused', async () => {
      expect(await call('holdAllow', { project: 'conformance', item: 'free' })).toEqual(
        refused('not_held')
      );
      expect(await call('holdWithdraw', { project: 'conformance' })).toEqual(
        refused('nothing_to_withdraw')
      );
    });

    test('a project nothing registered names is refused', async () => {
      expect(await call('holdSet', { project: 'no-such-project' })).toEqual(
        refused('unknown_project')
      );
      expect(await call('holdWithdraw', { project: 'no-such-project', item: 'x' })).toEqual(
        refused('unknown_project')
      );
    });

    test('a project name two projects share is refused with each of them', async () => {
      // Registration refuses a second project of the same name; an install from before it can
      // still hold two, so the rows go in directly.
      const { getDatabase } = await import('../db/connection');
      const twins = ['hold-twin-a', 'hold-twin-b'];
      for (const id of twins)
        await getDatabase().query(
          "INSERT INTO remote_agent_codebases (id, name, default_cwd) VALUES ($1, 'hold-twin', $2)",
          [id, join(host.home, id)]
        );
      expect(await call('holdSet', { project: 'hold-twin' })).toEqual(
        refused('project_ambiguous', {
          candidates: expect.arrayContaining(twins.map(id => ({ id, name: 'hold-twin' }))),
        })
      );
    });

    test('a project key two projects share is refused with each of them, and nothing is held', async () => {
      // Two folder projects whose names slug alike share a key but not a name, so the key,
      // not the name, is what is ambiguous.
      const { getDatabase } = await import('../db/connection');
      const twins = [
        { id: 'hold-key-twin-a', name: 'Hold Key Twin' },
        { id: 'hold-key-twin-b', name: 'hold-key-twin' },
      ];
      for (const { id, name } of twins)
        await getDatabase().query(
          "INSERT INTO remote_agent_codebases (id, name, default_cwd, kind) VALUES ($1, $2, $3, 'folder')",
          [id, name, join(host.home, id)]
        );
      const key = '_folder/hold-key-twin';
      expect(await call('holdSet', { project: key })).toEqual(
        refused('project_ambiguous', {
          candidates: expect.arrayContaining(twins.map(({ id, name }) => ({ id, name }))),
        })
      );
      expect((await host.store.listHolds()).holds).toEqual([]);
    });

    test('an item is held until a pull request merges', async () => {
      const key = await projectKey();
      const wait = { project: 'conformance', item: 'waiting' };
      const until = (state: string) => `https://git.example.test/acme/app/pull/${state}`;
      const set = (url: string) => call('holdSet', { ...wait, untilPullRequest: url });
      const read = (answer: string) => ({
        kind: 'pull_request_merged',
        read: { answer, why: expect.any(String), at: expect.any(String) },
      });
      expect(await set(until('open'))).toMatchObject({
        ok: true,
        result: {
          hold: { until: { ...read('not_yet'), pullRequest: until('open') } },
          alreadySet: false,
        },
      });
      expect(await set(until('open'))).toMatchObject({ ok: true, result: { alreadySet: true } });
      expect(await set(until('closed'))).toMatchObject({
        ok: true,
        result: { hold: { until: read('cannot') } },
      });
      // A forge that cannot be read is not yet, and says why; a merged one keeps nothing.
      expect(await set(until('unreadable'))).toMatchObject({
        ok: true,
        result: {
          hold: {
            until: { read: { answer: 'not_yet', why: expect.stringContaining('no token') } },
          },
        },
      });
      expect(await set(until('merged'))).toMatchObject({
        ok: true,
        result: { hold: { until: read('met') } },
      });
      expect(
        (await host.store.listHolds()).holds.map(hold =>
          hold.until?.kind === 'pull_request_merged' ? hold.until.pullRequest : hold
        )
      ).toEqual(expect.arrayContaining(['open', 'closed', 'unreadable'].map(until)));
      expect((await host.store.listHolds()).holds).toHaveLength(3);

      for (const url of [
        'https://git.example.test/acme/app/issues/7',
        'https://user:secret@git.example.test/acme/app/pull/open',
        'file:///etc/passwd',
        'pull/7',
      ])
        expect(await set(url)).toEqual(refused('input_invalid'));
      expect(await call('holdSet', { install: true, untilPullRequest: until('open') })).toEqual(
        refused('input_invalid')
      );

      await host.store.recordItemChange({
        projectKey: key,
        key: 'waiting',
        change: until('9'),
        number: null,
        fromRun: null,
      });
      expect(await set(until('9'))).toEqual(refused('waits_on_itself'));
    });

    test('an item is held until another one lands, and the condition is withdrawn by its set id', async () => {
      const key = await projectKey();
      await host.store.recordItemTitle({ projectKey: key, key: 'awaited', title: 'Awaited' });
      const wait = { project: 'conformance', item: 'waiting', untilItem: 'awaited' };
      const read = (answer: string, why: string) => ({
        kind: 'item_landed',
        item: { id: expect.any(String), projectKey: key, key: 'awaited', title: 'Awaited' },
        read: { answer, why, at: expect.any(String) },
      });
      const set = await call('holdSet', { ...wait, reason: 'needs it' });
      expect(set).toMatchObject({
        ok: true,
        result: {
          hold: { reason: 'needs it', until: read('not_yet', 'awaited is open') },
          alreadySet: false,
        },
      });
      expect(await call('holdSet', wait)).toMatchObject({ ok: true, result: { alreadySet: true } });
      const { hold } = (set as { result: { hold: { id: string; setId: string } } }).result;
      expect(await call('holdList', {})).toMatchObject({
        ok: true,
        result: { holds: [{ id: hold.id, until: read('not_yet', 'awaited is open') }] },
      });

      const scope = { project: 'conformance', item: 'waiting' };
      expect(await call('holdWithdraw', scope)).toEqual({
        ok: false,
        refusal: {
          code: 'nothing_to_withdraw',
          message: expect.stringContaining(`--set-id ${hold.setId}`),
        },
      });
      expect(await call('holdWithdraw', { ...scope, setId: hold.setId })).toMatchObject({
        ok: true,
        result: { withdrawn: 'hold', hold: { id: hold.id } },
      });

      expect(await call('holdSet', { ...wait, untilItem: 'no-such-item' })).toEqual(
        refused('unknown_item')
      );
      expect(await call('holdSet', { ...wait, untilItem: 'waiting' })).toEqual(
        refused('waits_on_itself')
      );
      expect(await call('holdSet', { install: true, untilItem: 'awaited' })).toEqual(
        refused('input_invalid')
      );
      expect(await call('holdSet', { ...wait, untilItem: '' })).toEqual(refused('input_invalid'));

      await host.store.recordItemLink({
        projectKey: key,
        fromKey: 'member',
        toKey: 'waiting',
        kind: 'part_of',
        by: null,
        byProof: null,
        via: 'cli',
        fromRun: null,
      });
      await call('holdSet', wait);
      expect(await call('holdAllow', { project: 'conformance', item: 'member' })).toEqual(
        refused('conditional')
      );

      await host.store.recordItemMerge({
        projectKey: key,
        key: 'awaited',
        change: 'https://example.com/pull/1',
        commit: null,
        at: new Date().toISOString(),
        via: 'cli',
        fromRun: null,
      });
      expect(await call('holdSet', { ...wait, item: 'late' })).toMatchObject({
        ok: true,
        result: { hold: { until: read('met', 'awaited has landed') }, alreadySet: false },
      });
      expect((await host.store.listHolds()).holds).toHaveLength(1);
    });

    test('a set or withdrawal names a project or the install, never both and never neither', async () => {
      for (const name of ['holdSet', 'holdWithdraw'] as const) {
        expect(await call(name, {})).toEqual(refused('input_invalid'));
        expect(await call(name, { install: true, project: 'conformance' })).toEqual(
          refused('input_invalid')
        );
      }
      expect(await call('holdList', {})).toEqual({ ok: true, result: { holds: [], allows: [] } });
    });

    test('an input that does not fit is refused before anything is written', async () => {
      expect(await call('holdSet', { item: 'orphan' })).toEqual(refused('input_invalid'));
      expect(await call('holdWithdraw', { item: 'orphan' })).toEqual(refused('input_invalid'));
      expect(await call('holdAllow', { item: 'orphan' })).toEqual(refused('input_invalid'));
      expect(await call('holdSet', { scope: 'install' })).toEqual(refused('input_invalid'));
      expect(await call('holdList', { scope: 'install' })).toEqual(refused('input_invalid'));
      // An item key is at most 200 characters, as everywhere an item is named.
      const long = 'k'.repeat(201);
      for (const name of ['holdSet', 'holdAllow', 'holdWithdraw'] as const)
        expect(await call(name, { project: 'conformance', item: long })).toEqual(
          refused('input_invalid')
        );
      expect(await call('holdList', {})).toEqual({ ok: true, result: { holds: [], allows: [] } });
    });
  });
}
