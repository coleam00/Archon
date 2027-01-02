import { describe, expect, test } from 'bun:test';
import { z } from 'zod';
import {
  checkoutRelease,
  PROBLEM_MAX_LENGTH,
  storedBindingRefusalSchema,
  storedBindingRefusal,
  storedProblem,
} from './binding-refusal';
import { shellWord } from '@archon/paths/shell-word';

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
    `archon workflow runs --item ${shellWord('issue 1')} lists them`
  );
});

/**
 * The stored refusal as v0.19.0 reads it, frozen: its nested shapes are kept loose, since only
 * the outer object decides whether a key it does not know reads.
 */
const shippedStoredRefusalSchema = z.object({
  reason: z.string().min(1),
  limit: z.unknown().optional(),
  fileSetting: z.unknown().optional(),
  checkoutHeld: z.unknown().optional(),
  binding: z.unknown().optional(),
});

test('a refusal that records what failed still reads, as its stage, under the shipped reader', () => {
  const stored = storedBindingRefusal('launch_preparation_failed', { problem: 'it broke' });
  expect(shippedStoredRefusalSchema.parse(JSON.parse(stored))).toEqual({
    reason: 'launch_preparation_failed',
  });
  expect(storedBindingRefusalSchema.parse(JSON.parse(stored)).problem).toBe('it broke');
});

describe('storedProblem', () => {
  test('a problem within the bound is stored as given', () => {
    const text = `${'a'.repeat(PROBLEM_MAX_LENGTH - 1)}.`;
    expect(storedProblem(text)).toBe(text);
  });

  test('a longer problem is cut, keeps what failed and what was said last, and still reads as a refusal', () => {
    const problem = storedProblem(
      `git fetch origin failed\n${'e'.repeat(5000)}\nfatal: no route to host`
    );
    expect(problem).toStartWith('git fetch origin failed\n');
    expect(problem).toEndWith('\nfatal: no route to host');
    expect(problem.length).toBeLessThan(PROBLEM_MAX_LENGTH + 100);
    expect(
      storedBindingRefusalSchema.parse({ reason: 'launch_preparation_failed', problem }).problem
    ).toBe(problem);
  });

  test('a secret the cut would split is masked before the cut', () => {
    const remote = 'https://someone:ghp_straddlingsecret@example.com/repo.git';
    // The kept start ends, or the kept end begins, in the middle of the secret.
    const atStart = `${'x'.repeat(PROBLEM_MAX_LENGTH / 4 - 30)}${remote}${'y'.repeat(3000)}`;
    const atEnd = `${'x'.repeat(3000)}${remote}${'y'.repeat((PROBLEM_MAX_LENGTH * 3) / 4 - 30)}`;
    for (const text of [atStart, atEnd]) {
      const problem = storedProblem(text);
      expect(problem.length).toBeLessThan(text.length);
      expect(problem).not.toMatch(/ghp_|secret/);
    }
  });
});
