/**
 * The item record operations' conformance fixtures: every surface (core called directly, the
 * CLI, HTTP) runs them through its own transport, from `runOperatorConformance`, and must
 * return the same result, or the same refusal, for the same input. Who may record is the
 * table's admin check, proven for every admin entry by `operator-permissions.conformance`.
 */
import { describe, expect, test } from 'bun:test';
import { itemMergeRecordedSchema } from '@archon/workflows/schemas/item-merge';
import type { ConformanceHost } from './operation.conformance';

export function itemRecordConformance(host: ConformanceHost): void {
  describe('item record operations', () => {
    const { call } = host;
    const refused = (code: string) => ({
      ok: false as const,
      refusal: expect.objectContaining({ code, message: expect.stringMatching(/\S/) }),
    });
    const projectKey = async (): Promise<string> => {
      const { getCodebase } = await import('../db/codebases');
      const { projectRefForCodebase } = await import('./attention-queue');
      const codebase = await getCodebase(host.codebaseId);
      if (codebase === null) throw new Error('The conformance project is not registered.');
      return projectRefForCodebase(codebase).key;
    };
    const target = (item: string) => ({ project: 'conformance', item });

    test('a change on a key no run has used writes the item, and recording again replaces it', async () => {
      const first = await call('itemChangeRecord', {
        ...target('change-new'),
        change: 'https://example.test/pull/1',
        number: 1,
      });
      expect(first).toEqual({
        ok: true,
        result: {
          change: 'https://example.test/pull/1',
          number: 1,
          recordedAt: expect.any(String),
          fromRun: null,
        },
      });
      const again = await call('itemChangeRecord', {
        ...target('change-new'),
        change: 'https://example.test/pull/2',
      });
      expect(again).toMatchObject({
        ok: true,
        result: { change: 'https://example.test/pull/2', number: null },
      });
      const item = await host.store.getItemRuns(await projectKey(), 'change-new');
      expect(await host.store.getItemChange(item?.item.id ?? '')).toMatchObject({
        change: 'https://example.test/pull/2',
      });
    });

    test('a merge is recorded once, keeps the landing already recorded, and is never written on an unknown key', async () => {
      const key = await projectKey();
      await host.store.recordItemLanding({
        projectKey: key,
        key: 'merge-once',
        branch: 'release/1',
        fromRun: null,
      });
      const merge = {
        ...target('merge-once'),
        change: 'https://example.test/pull/3',
        at: '2026-11-02T10:00:00Z',
        commit: 'a'.repeat(40),
      };
      const first = await call('itemMergeRecord', merge);
      expect(first).toEqual({
        ok: true,
        result: {
          recorded: true,
          merge: {
            change: merge.change,
            commit: merge.commit,
            at: '2026-11-02T10:00:00.000Z',
            recordedAt: expect.any(String),
            via: expect.stringMatching(/\S/),
            fromRun: null,
          },
        },
      });
      if (!first.ok) throw new Error(first.refusal.message);
      const { commit: _, ...uncommitted } = merge;
      const again = await call('itemMergeRecord', {
        ...uncommitted,
        change: 'https://example.test/pull/4',
      });
      const { merge: kept } = itemMergeRecordedSchema.parse(first.result);
      expect(again).toEqual({ ok: true, result: { merge: kept, recorded: false } });
      const item = await host.store.getItemRuns(key, 'merge-once');
      expect(await host.store.getItemLanding(item?.item.id ?? '')).toMatchObject({
        branch: 'release/1',
      });

      expect(await call('itemMergeRecord', { ...merge, item: 'merge-unknown' })).toEqual(
        refused('unknown_item')
      );
      expect(await host.store.getItemRuns(key, 'merge-unknown')).toBeNull();
    });

    test('a merge with its branch records the landing only when the item has none', async () => {
      const key = await projectKey();
      const landingOf = async (item: string) =>
        host.store.getItemLanding((await host.store.getItemRuns(key, item))?.item.id ?? '');
      const merge = {
        ...target('merge-branch'),
        change: 'https://example.test/pull/5',
        at: '2026-11-02T10:00:00Z',
        branch: 'main',
      };
      // The item exists, as one a run is on does, with no landing yet.
      await call('itemChangeRecord', { ...target('merge-branch'), change: merge.change });
      expect(await call('itemMergeRecord', merge)).toMatchObject({
        ok: true,
        result: { recorded: true, outcome: 'recorded' },
      });
      expect(await landingOf('merge-branch')).toMatchObject({ branch: 'main' });
      expect(await call('itemMergeRecord', merge)).toMatchObject({
        ok: true,
        result: { recorded: false, outcome: 'already_recorded' },
      });
      expect(
        await call('itemMergeRecord', {
          ...merge,
          change: 'https://example.test/pull/6',
          branch: 'other',
        })
      ).toMatchObject({ ok: true, result: { recorded: false, outcome: 'already_recorded' } });
      expect(await landingOf('merge-branch')).toMatchObject({ branch: 'main' });

      await host.store.recordItemLanding({
        projectKey: key,
        key: 'merge-landed',
        branch: 'release/2',
        fromRun: null,
      });
      expect(
        await call('itemMergeRecord', { ...merge, item: 'merge-landed', branch: 'main' })
      ).toMatchObject({ ok: true, result: { recorded: true, outcome: 'landing_kept' } });
      expect(await landingOf('merge-landed')).toMatchObject({ branch: 'release/2' });

      expect(await call('itemMergeRecord', { ...merge, item: 'merge-unknown' })).toEqual(
        refused('unknown_item')
      );
      expect(await call('itemMergeRecord', { ...merge, branch: 'bad..branch' })).toEqual(
        refused('input_invalid')
      );
    });

    test('an unknown project and an input the records cannot hold are refused', async () => {
      const merge = { ...target('merge-once'), change: 'pr', at: '2026-11-02T10:00:00Z' };
      expect(
        await call('itemChangeRecord', { ...target('x'), project: 'nowhere', change: 'pr' })
      ).toEqual(refused('unknown_project'));
      expect(await call('itemMergeRecord', { ...merge, project: 'nowhere' })).toEqual(
        refused('unknown_project')
      );
      // A time without an offset is ISO; the refusal says what is missing.
      expect(await call('itemMergeRecord', { ...merge, at: '2026-11-02T10:00:00' })).toEqual({
        ok: false,
        refusal: expect.objectContaining({
          code: 'input_invalid',
          message: expect.stringContaining('must be an ISO time with an offset'),
        }),
      });
      expect(await call('itemMergeRecord', { ...merge, commit: 'abc' })).toEqual({
        ok: false,
        refusal: expect.objectContaining({
          code: 'input_invalid',
          message: expect.stringContaining('must be a full lowercase commit hash'),
        }),
      });
      expect(await call('itemChangeRecord', { ...target('x'), change: '' })).toEqual(
        refused('input_invalid')
      );
    });
  });
}
