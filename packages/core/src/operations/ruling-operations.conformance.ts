/**
 * The ruling operations' conformance fixtures: every surface (core called directly, the CLI,
 * HTTP) runs them through its own transport, from `runOperatorConformance`, and must return the
 * same result, or the same refusal, for the same input. Who may rule is the table's admin check,
 * proven for every admin entry by `operator-permissions.conformance`. What a ruling does to a
 * start caused after it is `item-ask-starts.conformance`'s.
 */
import { describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import type { ConformanceHost } from './operation.conformance';

export function rulingConformance(host: ConformanceHost): void {
  describe('ruling operations', () => {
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

    test('a ruling on a key no run has used writes the item, and the item reads it back', async () => {
      const outcome = await call('rulingRecord', {
        project: 'conformance',
        item: 'ruling-new',
        text: 'Leave the chat readers for a follow-up.',
      });
      const key = await projectKey();
      expect(outcome).toEqual({
        ok: true,
        result: {
          ruling: expect.objectContaining({
            kind: 'ruling',
            text: 'Leave the chat readers for a follow-up.',
            withdrawn: null,
          }),
          item: { projectKey: key, key: 'ruling-new' },
          unreached: [],
        },
      });
      const item = await host.store.getItemRuns(key, 'ruling-new');
      expect(item?.runs).toEqual([]);
      if (!outcome.ok) throw new Error(outcome.refusal.message);
      const { rulingResultSchema } = await import('./ruling-operations');
      const { ruling } = rulingResultSchema.parse(outcome.result);
      expect(await host.store.listItemRulings(item?.item.id ?? '')).toEqual([ruling]);
    });

    test('a ruling names the waiting starts caused before it; its withdrawal those caused while it stood', async () => {
      const { getDatabase } = await import('../db/connection');
      // Read at each query: the CLI surface closes the database a call opened.
      const db = { query: (sql: string, params?: unknown[]) => getDatabase().query(sql, params) };
      const key = await projectKey();
      const first = await call('rulingRecord', {
        project: 'conformance',
        item: 'ruling-wait',
        text: 'Keep it behind a flag.',
      });
      if (!first.ok) throw new Error(first.refusal.message);
      const { rulingResultSchema } = await import('./ruling-operations');
      const firstId = rulingResultSchema.parse(first.result).ruling.id;
      const itemId = (await host.store.getItemRuns(key, 'ruling-wait'))?.item.id ?? '';
      // The first ruling was recorded two minutes ago, so a start can be caused before it and
      // one while it stood.
      const at = (ago: number) => new Date(Date.now() - ago).toISOString();
      const beforeRuling = at(180_000);
      const whileStanding = at(60_000);
      const later = at(-3_600_000);
      await db.query('UPDATE remote_agent_item_rulings SET created_at = $1 WHERE id = $2', [
        at(120_000),
        firstId,
      ]);
      const receipts: string[] = [];
      const requests: string[] = [];
      const receipt = async (receivedAt: string): Promise<string> => {
        const id = randomUUID();
        await db.query(
          `INSERT INTO remote_agent_start_receipts (id, source_instance_id, content_digest, received_at, outcome)
           VALUES ($1, 'ruling-conformance', 'digest', $2, 'matched')`,
          [id, receivedAt]
        );
        receipts.push(id);
        return id;
      };
      const queue = async (receiptId: string | null): Promise<string> => {
        const id = randomUUID();
        const launch = JSON.stringify({
          version: 2,
          run: {
            id,
            workflow_name: 'build',
            codebase_id: host.codebaseId,
            user_message: '',
            metadata: {},
          },
          execution: {
            cwd: host.home,
            conversationId: 'conformance',
            isolation: { kind: 'in-place' },
          },
        });
        // On a host no drain here serves, so the start stays queued.
        await db.query(
          `INSERT INTO remote_agent_resource_start_requests
             (id, resource_key, host_id, overlap_policy, status, launch, item_id, receipt_id)
           VALUES ($1, 'ruling', 'ruling-host', 'queue', 'queued', $2, $3, $4)`,
          [id, launch, itemId, receiptId]
        );
        requests.push(id);
        return id;
      };
      try {
        await db.query(
          "INSERT INTO remote_agent_resource_slots (resource_key) VALUES ('ruling') ON CONFLICT DO NOTHING"
        );
        const queuedBefore = await queue(await receipt(beforeRuling));
        const queuedWhile = await queue(await receipt(whileStanding));
        // Caused after both changes, so it carries them; and a hand start, which maps no answers.
        await queue(await receipt(later));
        await queue(null);
        // A binding not yet prepared, its checkout in the conformance project.
        const heldWhile = await receipt(whileStanding);
        await db.query(
          `INSERT INTO remote_agent_start_receipt_bindings
             (receipt_id, binding_id, host_id, intent, item_key, preparation_status)
           VALUES ($1, 'ruling-binding', 'ruling-host', $2, 'ruling-wait', 'pending')`,
          [heldWhile, JSON.stringify({ launch: { cwd: host.home, workflowName: 'build' } })]
        );
        const queued = (requestId: string, receivedAt: string) => ({
          phase: 'queued',
          startId: requestId,
          requestId,
          workflow: 'build',
          receivedAt,
        });
        const held = {
          phase: 'unprepared',
          startId: null,
          receiptId: heldWhile,
          bindingId: 'ruling-binding',
          workflow: 'build',
          receivedAt: whileStanding,
        };

        expect(
          await call('rulingRecord', {
            project: 'conformance',
            item: 'ruling-wait',
            text: 'Do not accept an empty outcome.',
          })
        ).toEqual({
          ok: true,
          result: {
            ruling: expect.objectContaining({ text: 'Do not accept an empty outcome.' }),
            item: { projectKey: key, key: 'ruling-wait' },
            // Every start caused before this ruling runs without it.
            unreached: [
              queued(queuedBefore, beforeRuling),
              queued(queuedWhile, whileStanding),
              held,
            ],
          },
        });

        expect(await call('rulingWithdraw', { ruling: firstId })).toEqual({
          ok: true,
          result: {
            ruling: expect.objectContaining({
              id: firstId,
              withdrawn: expect.objectContaining({ at: expect.any(String) }),
            }),
            item: { projectKey: key, key: 'ruling-wait' },
            // Only the starts caused while the ruling stood hold it; the one before never had it.
            unreached: [queued(queuedWhile, whileStanding), held],
          },
        });
        expect(await call('rulingWithdraw', { ruling: firstId })).toEqual(
          refused('already_withdrawn')
        );
      } finally {
        // Gone, so no later fixture reads or drains them.
        for (const id of requests)
          await db.query('DELETE FROM remote_agent_resource_start_requests WHERE id = $1', [id]);
        for (const id of receipts) {
          await db.query('DELETE FROM remote_agent_start_receipt_bindings WHERE receipt_id = $1', [
            id,
          ]);
          await db.query('DELETE FROM remote_agent_start_receipts WHERE id = $1', [id]);
        }
      }
    });

    // Who may rule is fixed here, not read from the declaration: an item has no starter, so
    // the operator's side or an admin.
    if (host.signsIn)
      test('a signed-in member may not record or withdraw a ruling, and nothing is written', async () => {
        const { signedIn } = await import('./operator-permissions.conformance');
        const key = await projectKey();
        const recorded = await call('rulingRecord', {
          project: 'conformance',
          item: 'ruling-member',
          text: 'Recorded by the operator.',
        });
        if (!recorded.ok) throw new Error(recorded.refusal.message);
        const { rulingResultSchema } = await import('./ruling-operations');
        const { ruling } = rulingResultSchema.parse(recorded.result);
        const member = await signedIn(host, 'member');
        expect(
          await host.callAs(member, 'rulingRecord', {
            project: 'conformance',
            item: 'ruling-member',
            text: 'Recorded by a member.',
          })
        ).toEqual(refused('not_permitted'));
        expect(await host.callAs(member, 'rulingWithdraw', { ruling: ruling.id })).toEqual(
          refused('not_permitted')
        );
        const itemId = (await host.store.getItemRuns(key, 'ruling-member'))?.item.id ?? '';
        expect(await host.store.listItemRulings(itemId)).toEqual([ruling]);
        // An admin may.
        const admin = await signedIn(host, 'admin');
        expect(await host.callAs(admin, 'rulingWithdraw', { ruling: ruling.id })).toMatchObject({
          ok: true,
        });
      });

    test('an unknown project, blank text and an unknown ruling are refused', async () => {
      expect(
        await call('rulingRecord', { project: 'no-such-project', item: 'x', text: 'y' })
      ).toEqual(refused('unknown_project'));
      expect(await call('rulingRecord', { project: 'conformance', item: 'x', text: '  ' })).toEqual(
        refused('input_invalid')
      );
      expect(await call('rulingWithdraw', { ruling: 'no-such-ruling' })).toEqual(
        refused('unknown_ruling')
      );
    });
  });
}
