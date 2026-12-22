import { describe, expect, test } from 'bun:test';
import { EVENT_DERIVED_INTENT_KEYS, splitEventDerived } from './event-derived-intent';
import { type ResourceStartBindingIntent, triggerConfigSchema } from './resource-start';

const binding = {
  bindingId: 'proof',
  bindingRevision: null,
  hostId: 'host',
  runAsUserId: 'user',
  resource: 'proof:resource',
  overlap: 'queue',
  launch: { cwd: '/project', workflowName: 'proof', inputs: {}, isolation: { kind: 'in-place' } },
} as const;

// A value for every event-derived key; a key added to the list without one fails here.
const eventValues: Required<
  Pick<ResourceStartBindingIntent, (typeof EVENT_DERIVED_INTENT_KEYS)[number]>
> = {
  eventInputs: { number: '7' },
  checkoutFrom: { runId: 'run', branch: 'feature', commit: 'a'.repeat(40) },
  checkoutPr: { repo: { host: 'github.com', path: 'owner/repo' }, number: 7 },
};

describe('event-derived intent keys', () => {
  test('splitEventDerived moves every event-derived key out of the rest', () => {
    const { event, rest } = splitEventDerived({ ...binding, itemKey: 'issue-7', ...eventValues });
    for (const key of EVENT_DERIVED_INTENT_KEYS) {
      expect(event[key]).toEqual(eventValues[key]);
      expect(key in rest).toBe(false);
    }
    expect(rest).toEqual({ ...binding, itemKey: 'issue-7' });
  });

  test('a binding file refuses every event-derived key', () => {
    expect(
      triggerConfigSchema.safeParse({ version: 1, sourceInstanceId: 'fire', binding }).success
    ).toBe(true);
    for (const key of EVENT_DERIVED_INTENT_KEYS) {
      const config = {
        version: 1,
        sourceInstanceId: 'fire',
        binding: { ...binding, [key]: eventValues[key] },
      };
      expect(triggerConfigSchema.safeParse(config).success).toBe(false);
    }
  });
});
