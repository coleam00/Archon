import { describe, expect, test } from 'bun:test';
import { redactCredentialText } from '@archon/paths/credential-redaction';
import { PROBLEM_MAX_LENGTH, storedProblem } from '../schemas/binding-refusal';
import type { IWorkflowStore } from '../store';

/** What a store keeps of a receipt's bindings that started nothing. */
export function describeEvaluatedBindingConformance(getStore: () => IWorkflowStore): void {
  describe('bindings that started nothing', () => {
    test('a binding refused before a start was recorded reads back why, and one that matched nothing reads back no refusal', async () => {
      const reason = `https://user:hunter2@example.com refused ${'x'.repeat(PROBLEM_MAX_LENGTH)}`;
      const route = { kind: 'readd_label', label: 'build' } as const;
      const fault = { kind: 'input', input: 'label', field: '/label', problem: 'missing' } as const;
      const evaluated = { bindingRevision: 'v1', status: 'rejected' } as const;
      const receipt = {
        id: crypto.randomUUID(),
        sourceInstanceId: 'source',
        deliveryId: 'delivery',
        contentDigest: 'digest',
        receivedAt: new Date().toISOString(),
        occurredAt: null,
        sourceActor: null,
      };
      const store = getStore();
      await store.acceptStartReceipt({
        receipt,
        outcome: 'unmatched',
        reason: `nothing started: ${reason}`,
        bindings: [],
        route,
        evaluatedBindings: [
          { ...evaluated, bindingId: 'a', reason, fault },
          {
            ...evaluated,
            bindingId: 'b',
            reason: 'inputs',
            refused: {
              workflow: 'conformance',
              reason: 'inputs_unmapped',
              route: { kind: 'wake' },
              binding: { file: 'b.json', reason, fix: 'fix b.json' },
            },
          },
          { ...evaluated, bindingId: 'c', status: 'unmatched', reason: 'no match' },
        ],
      });
      const read = await store.getStartReceipt(receipt.id);
      const [source, handOff, unmatched] = read?.bindings ?? [];
      expect(source?.refusal).toEqual({
        reason: 'rejected_by_source',
        route,
        fault,
        problem: storedProblem(reason),
      });
      // Masked in every copy, and cut only in `problem`.
      const masked = redactCredentialText(reason);
      expect(source?.error).toBe(masked);
      expect(read?.reason).toBe(`nothing started: ${masked}`);
      expect(handOff?.refusal).toEqual({
        reason: 'inputs_unmapped',
        route: { kind: 'wake' },
        binding: { file: 'b.json', reason: masked, fix: 'fix b.json' },
      });
      expect(JSON.stringify(read)).not.toContain('hunter2');
      expect(unmatched).toMatchObject({ bindingId: 'c', status: 'unmatched' });
      expect(unmatched?.refusal).toBeUndefined();
    });
  });
}
