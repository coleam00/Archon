import { expect, test } from 'bun:test';
import {
  checkoutRelease,
  storedBindingRefusalSchema,
  storedBindingRefusal,
} from './binding-refusal';

test('a refusal still names its holder when a newer binary wrote what it waits for', () => {
  const held = { runId: 'run', requestId: 'request' };
  const stored = storedBindingRefusal('checkout_refused', { checkoutHeld: held });
  const newer = { ...JSON.parse(stored), checkoutHeld: { ...held, waitingFor: 'moonrise' } };
  expect(storedBindingRefusalSchema.parse(newer)).toEqual({
    reason: 'checkout_refused',
    checkoutHeld: { ...held, waitingFor: undefined },
  });
});

test('the release advice is a command a shell reads, whatever the item is called', () => {
  expect(checkoutRelease({ runId: 'run', waitingFor: 'waits', itemKey: 'issue 1' })).toBe(
    "archon workflow runs --item 'issue 1' lists them"
  );
});
