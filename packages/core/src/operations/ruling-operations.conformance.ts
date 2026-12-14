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

    test('a ruling and its withdrawal name each start waiting on the item that was caused before them', async () => {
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

      const earlier = new Date(Date.now() - 60_000).toISOString();
      const later = new Date(Date.now() + 3_600_000).toISOString();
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
        const queuedEarlier = await queue(await receipt(earlier));
        // Caused after the ruling, so it carries it; and a hand start, which maps no answers.
        await queue(await receipt(later));
        await queue(null);
        // A binding not yet prepared, its checkout in the conformance project.
        const heldEarlier = await receipt(earlier);
        await db.query(
          `INSERT INTO remote_agent_start_receipt_bindings
             (receipt_id, binding_id, host_id, intent, item_key, preparation_status)
           VALUES ($1, 'ruling-binding', 'ruling-host', $2, 'ruling-wait', 'pending')`,
          [heldEarlier, JSON.stringify({ launch: { cwd: host.home, workflowName: 'build' } })]
        );
        const unreached = [
          { phase: 'queued', requestId: queuedEarlier, workflow: 'build', receivedAt: earlier },
          {
            phase: 'unprepared',
            receiptId: heldEarlier,
            bindingId: 'ruling-binding',
            workflow: 'build',
            receivedAt: earlier,
          },
        ];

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
            unreached,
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
            unreached,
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
