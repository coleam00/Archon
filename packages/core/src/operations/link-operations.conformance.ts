/**
 * The link operations' conformance fixtures: every surface (core called directly, the CLI,
 * HTTP) runs them through its own transport, from `runOperatorConformance`, and must return the
 * same result, or the same refusal, for the same input. Who may link is the table's admin
 * check, proven for every admin entry by `operator-permissions.conformance`. What the store
 * writes for a link is `item-links.conformance-harness`'s.
 */
import { describe, expect, test } from 'bun:test';
import { join } from 'node:path';
import { z } from 'zod';
import type { ConformanceHost } from './operation.conformance';

export function linkConformance(host: ConformanceHost): void {
  describe('link operations', () => {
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
    const linkId = async (outcome: Awaited<ReturnType<typeof call>>): Promise<string> => {
      if (!outcome.ok) throw new Error(outcome.refusal.message);
      const { itemLinkSchema } = await import('@archon/workflows/schemas/item-link');
      return z.object({ link: itemLinkSchema }).parse(outcome.result).link.id;
    };

    test('a link writes both items, reads from both sides, is recorded once and ends once', async () => {
      const key = await projectKey();
      const target = {
        project: 'conformance',
        item: 'link-piece',
        kind: 'part_of',
        to: 'link-whole',
      };
      const recorded = await call('linkRecord', target);
      expect(recorded).toEqual({
        ok: true,
        result: {
          link: expect.objectContaining({
            kind: 'part_of',
            from: expect.objectContaining({ projectKey: key, key: 'link-piece' }),
            to: expect.objectContaining({ projectKey: key, key: 'link-whole' }),
            ended: null,
          }),
          created: true,
        },
      });
      const id = await linkId(recorded);
      for (const side of ['link-piece', 'link-whole']) {
        const item = await host.store.getItemRuns(key, side);
        const links = await host.store.listItemLinks(item?.item.id ?? '');
        expect(links.map(link => ('id' in link ? link.id : link.linkId))).toEqual([id]);
      }

      const again = await call('linkRecord', target);
      expect(again).toEqual({
        ok: true,
        result: { link: expect.objectContaining({ id }), created: false },
      });

      const ended = await call('linkWithdraw', { link: id, project: 'conformance' });
      expect(ended).toEqual({
        ok: true,
        result: {
          link: expect.objectContaining({
            id,
            ended: expect.objectContaining({ at: expect.any(String), via: expect.any(String) }),
          }),
        },
      });
      expect(await call('linkWithdraw', { link: id })).toEqual(refused('already_ended'));
    });

    // Who recorded and who ended a link are kept. Only a surface that signs a user in names
    // the caller; the operator's own calls here declare no name.
    if (host.signsIn)
      test('a link records who recorded it and who ended it', async () => {
        const { signedIn } = await import('./operator-permissions.conformance');
        const userOf = async (identity: string): Promise<string> => {
          const user = await host.users.findOrCreateUserByPlatformIdentity('web', identity);
          if (user === null) throw new Error('the user was not created');
          return user.id;
        };
        const recorder = await signedIn(host, 'admin');
        const ender = await signedIn(host, 'admin');
        const recorded = await host.callAs(recorder, 'linkRecord', {
          project: 'conformance',
          item: 'link-attributed',
          kind: 'duplicate_of',
          to: 'link-kept',
        });
        expect(recorded).toMatchObject({
          ok: true,
          result: { link: { by: { userId: await userOf(recorder) } } },
        });
        const ended = await host.callAs(ender, 'linkWithdraw', { link: await linkId(recorded) });
        expect(ended).toMatchObject({
          ok: true,
          result: { link: { ended: { by: { userId: await userOf(ender) } } } },
        });
      });

    test('a link ended under another project is refused and stays active', async () => {
      const { createCodebase } = await import('../db/codebases');
      await createCodebase({ name: 'link-other', default_cwd: join(host.home, 'link-other') });
      const id = await linkId(
        await call('linkRecord', {
          project: 'conformance',
          item: 'link-waiting',
          kind: 'depends_on',
          to: 'link-first',
        })
      );
      expect(await call('linkWithdraw', { link: id, project: 'link-other' })).toEqual(
        refused('outside_project')
      );
      const item = await host.store.getItemRuns(await projectKey(), 'link-waiting');
      expect(await host.store.listItemLinks(item?.item.id ?? '')).toEqual([
        expect.objectContaining({ id, ended: null }),
      ]);
    });

    test('a self link, an unknown kind, an unknown project and an unknown link are refused', async () => {
      expect(
        await call('linkRecord', { project: 'conformance', item: 'x', kind: 'part_of', to: 'x' })
      ).toEqual(refused('self_link'));
      expect(
        await call('linkRecord', { project: 'conformance', item: 'x', kind: 'blocks', to: 'y' })
      ).toEqual(refused('input_invalid'));
      expect(
        await call('linkRecord', {
          project: 'no-such-project',
          item: 'x',
          kind: 'part_of',
          to: 'y',
        })
      ).toEqual(refused('unknown_project'));
      expect(await call('linkWithdraw', { link: 'no-such-link' })).toEqual(refused('unknown_link'));
      expect(
        await call('linkWithdraw', { link: 'no-such-link', project: 'no-such-project' })
      ).toEqual(refused('unknown_project'));
    });
  });
}
