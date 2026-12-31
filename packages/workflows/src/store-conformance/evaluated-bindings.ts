import { describe, expect, test } from 'bun:test';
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
        reason: 'nothing started',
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
            },
          },
          { ...evaluated, bindingId: 'c', status: 'unmatched', reason: 'no match' },
        ],
      });
      const [source, handOff, unmatched] =
        (await store.getStartReceipt(receipt.id))?.bindings ?? [];
      expect(source?.refusal).toEqual({
        reason: 'rejected_by_source',
        route,
        fault,
        problem: storedProblem(reason),
      });
      expect(source?.refusal?.problem).not.toContain('hunter2');
      expect(source?.error).toBe(reason);
      expect(handOff?.refusal).toEqual({ reason: 'inputs_unmapped', route: { kind: 'wake' } });
      expect(unmatched).toMatchObject({ bindingId: 'c', status: 'unmatched' });
      expect(unmatched?.refusal).toBeUndefined();
    });
  });
}
