import { expect, test } from 'bun:test';
import { storedBindingRefusalSchema, storedBindingRefusal } from './binding-refusal';

test('a refusal still names its holder when a newer binary wrote what it waits for', () => {
  const held = { runId: 'run', requestId: 'request' };
  const stored = storedBindingRefusal('checkout_refused', { checkoutHeld: held });
  const newer = { ...JSON.parse(stored), checkoutHeld: { ...held, waitingFor: 'moonrise' } };
  expect(storedBindingRefusalSchema.parse(newer)).toEqual({
    reason: 'checkout_refused',
    checkoutHeld: { ...held, waitingFor: undefined },
  });
});
