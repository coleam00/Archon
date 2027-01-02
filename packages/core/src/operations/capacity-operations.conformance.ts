/**
 * The capacity operations' conformance fixtures: every surface (core called directly, the
 * CLI, HTTP) runs them through its own transport, from `runOperatorConformance`, and must
 * return the same result, or the same refusal, for the same input.
 */
import { describe, expect, test } from 'bun:test';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { currentProcessOwner } from '@archon/paths/process-owner';
import type { ResourceStartIntent } from '@archon/workflows/schemas/resource-start';
import type { z } from 'zod';
import { tryAdmitProviderAttempt } from '../db/provider-attempts';
import type { listCapacityResultSchema } from './capacity-operations';
import type { ConformanceHost } from './operation.conformance';

type CapacityList = z.infer<typeof listCapacityResultSchema>;

/** The capacity operations' fixtures, over the install `host` opens. */
export function capacityConformance(host: ConformanceHost): void {
  describe('capacity operations', () => {
    const { call } = host;
    const configPath = () => join(host.home, 'config.yaml');
    const config = async (): Promise<string | null> =>
      readFile(configPath(), 'utf8').catch(() => null);

    /** A start on `resource`, from the host the install drains unless named, declaring capacity 1. */
    function intent(resource: string, hostId = host.hostId): ResourceStartIntent {
      const id = crypto.randomUUID();
      return {
        resource,
        capacity: 1,
        hostId,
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
      };
    }
    async function admit(start: ResourceStartIntent, status: 'admitted' | 'queued') {
      expect(await host.store.admitResourceStart(start)).toMatchObject({ status });
      return start.launch.run.id;
    }
    const statusOf = async (runId: string) => (await host.store.getWorkflowRun(runId))?.status;
    const holder = (runId: string) => ({ runId, workflowName: 'build' });
    const queued = (requestId: string, hostId = host.hostId) => ({
      requestId,
      hostId,
      workflowName: 'build',
      rank: 'new' as const,
    });

    test('a list is what admission reads: the slot, and a configured number no start used yet', async () => {
      const held = await admit(intent('listed'), 'admitted');
      const waiting = await admit(intent('listed'), 'queued');
      const slots = await host.store.listResourceSlots({ resources: ['listed'] });
      expect(slots).toEqual([
        {
          resource: 'listed',
          limit: 1,
          source: 'start',
          holders: [holder(held)],
          waiters: [],
          items: null,
          queued: [queued(waiting)],
        },
      ]);
      expect(await call('capacityList', { resource: 'listed' })).toEqual({
        ok: true,
        result: { resources: slots, attempts: [] },
      });
      expect(await call('capacitySet', { resource: 'unused', limit: 4 })).toMatchObject({
        ok: true,
        result: { resource: 'unused', limit: 4, slot: null },
      });
      const unused = {
        resource: 'unused',
        limit: 4,
        source: 'install_config',
        holders: [],
        waiters: [],
        items: null,
        queued: [],
      };
      expect(await call('capacityList', { resource: 'unused' })).toEqual({
        ok: true,
        result: { resources: [unused], attempts: [] },
      });
      // With no resource named, every slot admission reads and every configured number.
      const everything = await call('capacityList', {});
      expect(everything).toEqual({
        ok: true,
        result: {
          resources: [...(await host.store.listResourceSlots()), unused].sort((a, b) =>
            a.resource < b.resource ? -1 : 1
          ),
          attempts: expect.any(Array),
        },
      });
      expect(everything).toMatchObject({
        result: { resources: expect.arrayContaining([...slots, unused]) },
      });
    });

    test('an input that is not a resource name and a positive whole number changes nothing', async () => {
      const before = await config();
      for (const input of [
        { resource: 'refused', limit: 0 },
        { resource: 'refused', limit: -1 },
        { resource: 'refused', limit: 1.5 },
        { resource: 'refused', limit: 'x' },
        { resource: 'provider:claude', limit: 2 },
        { resource: 'refused' },
        { resource: 'refused', items: 0 },
        { resource: 'refused', items: 2, clearItems: true },
      ])
        expect(await call('capacitySet', input)).toMatchObject({
          ok: false,
          refusal: { code: 'input_invalid', message: expect.stringMatching(/\S/) },
        });
      expect(await config()).toBe(before);
    });

    test('the items limit is set beside the number of runs, listed, and removed', async () => {
      const resource = 'github:owner/name:build';
      const listed = async () => {
        const list = await call('capacityList', { resource });
        if (!list.ok) throw new Error(JSON.stringify(list));
        return (list.result as CapacityList).resources;
      };
      expect(await call('capacitySet', { resource, items: 2 })).toMatchObject({
        ok: true,
        result: { limit: null, previous: null, items: { limit: 2, previous: null } },
      });
      expect(await listed()).toMatchObject([
        { resource, limit: 1, source: 'start', items: { limit: 2, inWork: [] } },
      ]);
      expect(await call('capacitySet', { resource, limit: 3, items: 4 })).toMatchObject({
        ok: true,
        result: { limit: 3, previous: null, items: { limit: 4, previous: 2 } },
      });
      await admit(intent(resource), 'admitted');
      expect(await listed()).toMatchObject([{ limit: 3, items: { limit: 4, inWork: [] } }]);
      expect(await call('capacitySet', { resource, clearItems: true })).toMatchObject({
        ok: true,
        result: { limit: null, previous: null, items: { limit: null, previous: 4 } },
      });
      expect(await listed()).toMatchObject([{ limit: 3, items: null }]);
    });

    // A file that reads but that no write may keep: a write is checked against every provider
    // cap, and this one names no registered provider. A file that does not parse at all fails
    // the CLI before any command runs, so only a file that reads is refused on every surface.
    test('a config that cannot take the change is refused with its reason, and nothing is written', async () => {
      const before = await config();
      const written = 'concurrency:\n  providers:\n    no-such-provider: 1\n';
      await writeFile(configPath(), written);
      try {
        expect(await call('capacitySet', { resource: 'refused', limit: 2 })).toMatchObject({
          ok: false,
          refusal: { code: 'config_refused', message: expect.stringContaining('no-such-provider') },
        });
        expect(await readFile(configPath(), 'utf8')).toBe(written);
      } finally {
        await writeFile(configPath(), before ?? '');
      }
    });

    test('a raise admits the queued starts at once, and the holder keeps running', async () => {
      const held = await admit(intent('raised'), 'admitted');
      await host.store.claimPendingWorkflowRun(held);
      const first = await admit(intent('raised'), 'queued');
      const second = await admit(intent('raised'), 'queued');
      const outcome = await call('capacitySet', { resource: 'raised', limit: 3 });
      expect(outcome).toEqual({
        ok: true,
        result: {
          resource: 'raised',
          limit: 3,
          previous: null,
          items: null,
          drainedHosts: [host.hostId],
          refusedStarts: [],
          retryingStarts: [],
          failures: [],
          slot: {
            resource: 'raised',
            limit: 3,
            source: 'install_config',
            holders: expect.arrayContaining([held, first, second].map(holder)),
            waiters: [],
            items: null,
            queued: [],
          },
          undrainedHosts: [],
        },
      });
      expect(await statusOf(held)).toBe('running');
      expect(await statusOf(first)).toBe('pending');
    });

    test('a lower below the holders admits nothing and ends nothing', async () => {
      expect(await call('capacitySet', { resource: 'lowered', limit: 2 })).toMatchObject({
        ok: true,
      });
      const held = [
        await admit(intent('lowered'), 'admitted'),
        await admit(intent('lowered'), 'admitted'),
      ];
      for (const runId of held) await host.store.claimPendingWorkflowRun(runId);
      const waiting = await admit(intent('lowered'), 'queued');
      // Another machine's start: this install's drain does not cover its host.
      const elsewhere = await admit(intent('lowered', 'elsewhere-host'), 'queued');
      const outcome = await call('capacitySet', { resource: 'lowered', limit: 1 });
      expect(outcome).toEqual({
        ok: true,
        result: {
          resource: 'lowered',
          limit: 1,
          previous: 2,
          items: null,
          drainedHosts: [host.hostId],
          refusedStarts: [],
          retryingStarts: [],
          failures: [],
          slot: {
            resource: 'lowered',
            limit: 1,
            source: 'install_config',
            holders: expect.arrayContaining(held.map(holder)),
            waiters: [],
            items: null,
            queued: [queued(waiting), queued(elsewhere, 'elsewhere-host')],
          },
          undrainedHosts: ['elsewhere-host'],
        },
      });
      for (const runId of held) expect(await statusOf(runId)).toBe('running');
    });

    test('a listed attempt is released by its id, unless its process still runs here', async () => {
      const provider = 'conformance';
      const admitAttempt = async (owner: Partial<typeof currentProcessOwner> = {}) => {
        const attemptId = crypto.randomUUID();
        expect(
          await tryAdmitProviderAttempt({
            provider,
            capacity: 2,
            attemptId,
            owner: { ...currentProcessOwner, ...owner },
          })
        ).toMatchObject({ admitted: true });
        return attemptId;
      };
      const listAttempts = async (input: { resource?: string } = {}) => {
        const listed = await call('capacityList', input);
        if (!listed.ok) throw new Error(JSON.stringify(listed));
        return (listed.result as CapacityList).attempts;
      };
      const local = await admitAttempt();
      await admitAttempt({ host: 'elsewhere' });

      const { pid } = currentProcessOwner;
      const remote = (await listAttempts()).find(
        attempt => attempt.provider === provider && attempt.owner?.host === 'elsewhere'
      );
      if (!remote) throw new Error('The attempt held elsewhere is not listed');
      // Exact, so the owner's internal `instance` is not published.
      expect(remote).toEqual({
        provider,
        attemptId: expect.any(String),
        acquiredAt: expect.any(String),
        owner: { host: 'elsewhere', pid },
        ownerOnThisHost: false,
      });
      // A named resource is never a provider's, so the attempts are left out.
      expect(await listAttempts({ resource: 'listed' })).toEqual([]);

      expect(await call('capacityRelease', { attempt: local })).toMatchObject({
        ok: false,
        refusal: { code: 'owner_running', message: expect.stringContaining(local) },
      });
      expect(await call('capacityRelease', { attempt: remote.attemptId })).toEqual({
        ok: true,
        result: { attempt: remote.attemptId },
      });
      expect(await call('capacityRelease', { attempt: remote.attemptId })).toMatchObject({
        ok: false,
        refusal: { code: 'unknown_attempt', message: expect.stringContaining(remote.attemptId) },
      });
      const left = await listAttempts();
      expect(left.map(attempt => attempt.attemptId)).not.toContain(remote.attemptId);
      expect(left.find(attempt => attempt.attemptId === local)).toMatchObject({
        ownerOnThisHost: true,
      });

      // A corrupt owner record blocks every later admission for its provider, so it comes last.
      const corrupt = await admitAttempt({ pid: -999999 });
      expect((await listAttempts()).find(attempt => attempt.attemptId === corrupt)).toEqual({
        provider,
        attemptId: corrupt,
        acquiredAt: expect.any(String),
        owner: null,
        invalidOwner: expect.stringMatching(/\S/),
      });
      expect(await call('capacityRelease', { attempt: corrupt })).toEqual({
        ok: true,
        result: { attempt: corrupt },
      });
    });
  });
}
