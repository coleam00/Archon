/**
 * The capacity operations' conformance fixtures: every surface (core called directly, the
 * CLI, HTTP) runs them through its own transport, from `runOperatorConformance`, and must
 * return the same result, or the same refusal, for the same input.
 */
import { describe, expect, test } from 'bun:test';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { ResourceStartIntent } from '@archon/workflows/schemas/resource-start';
import type { ConformanceHost } from './operation.conformance';

/** The capacity operations' fixtures, over the install `host` opens. */
export function capacityConformance(host: ConformanceHost): void {
  describe('capacity operations', () => {
    const { call } = host;
    const configPath = () => join(host.home, 'config.yaml');
    const config = async (): Promise<string | null> =>
      readFile(configPath(), 'utf8').catch(() => null);

    /** A start on `resource` from the host the install drains, declaring capacity 1. */
    function intent(resource: string): ResourceStartIntent {
      const id = crypto.randomUUID();
      return {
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
      };
    }
    async function admit(start: ResourceStartIntent, status: 'admitted' | 'queued') {
      expect(await host.store.admitResourceStart(start)).toMatchObject({ status });
      return start.launch.run.id;
    }
    const statusOf = async (runId: string) => (await host.store.getWorkflowRun(runId))?.status;
    const holder = (runId: string) => ({ runId, workflowName: 'build' });
    const queued = (requestId: string) => ({
      requestId,
      hostId: host.hostId,
      workflowName: 'build',
    });

    test('a list is what admission reads: the slot, and a configured number no start used yet', async () => {
      const held = await admit(intent('listed'), 'admitted');
      const waiting = await admit(intent('listed'), 'queued');
      const slots = await host.store.listResourceSlots({ resources: ['listed'] });
      expect(slots).toEqual([
        {
          resource: 'listed',
          limit: 1,
          source: 'declared',
          holders: [holder(held)],
          queued: [queued(waiting)],
        },
      ]);
      expect(await call('capacityList', { resource: 'listed' })).toEqual({
        ok: true,
        result: { resources: slots },
      });
      expect(await call('capacitySet', { resource: 'unused', limit: 4 })).toMatchObject({
        ok: true,
        result: { resource: 'unused', limit: 4, slot: null },
      });
      expect(await call('capacityList', { resource: 'unused' })).toEqual({
        ok: true,
        result: {
          resources: [
            { resource: 'unused', limit: 4, source: 'install_config', holders: [], queued: [] },
          ],
        },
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
      ])
        expect(await call('capacitySet', input)).toMatchObject({
          ok: false,
          refusal: { code: 'input_invalid' },
        });
      expect(await config()).toBe(before);
    });

    test('a config that does not read is refused, and nothing is written', async () => {
      const before = await config();
      await writeFile(configPath(), 'concurrency: [broken\n');
      try {
        expect(await call('capacitySet', { resource: 'broken', limit: 2 })).toMatchObject({
          ok: false,
          refusal: { code: 'config_refused' },
        });
        expect(await readFile(configPath(), 'utf8')).toBe('concurrency: [broken\n');
      } finally {
        if (before === null) await writeFile(configPath(), '');
        else await writeFile(configPath(), before);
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
          drainedHosts: [host.hostId],
          failures: [],
          slot: {
            resource: 'raised',
            limit: 3,
            source: 'install_config',
            holders: expect.arrayContaining([held, first, second].map(holder)),
            queued: [],
          },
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
      const waiting = await admit(intent('lowered'), 'queued');
      const outcome = await call('capacitySet', { resource: 'lowered', limit: 1 });
      expect(outcome).toEqual({
        ok: true,
        result: {
          resource: 'lowered',
          limit: 1,
          previous: 2,
          drainedHosts: [host.hostId],
          failures: [],
          slot: {
            resource: 'lowered',
            limit: 1,
            source: 'install_config',
            holders: expect.arrayContaining(held.map(holder)),
            queued: [queued(waiting)],
          },
        },
      });
      for (const runId of held) expect(await statusOf(runId)).toBe('pending');
    });
  });
}
