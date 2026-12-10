/**
 * The console checks alias names with a copy of the engine's rule
 * (`aliasNameError` in `@archon/workflows/model-validation`) so a typo never
 * costs a round trip. `@archon/web` cannot import `@archon/workflows`, so this
 * runs both over the same names and requires identical results: the verdict and
 * the message the operator sees. The tier names come from the workflows schema,
 * so a new tier is checked here without an edit, and the web's own tier list
 * must equal it.
 */
import { describe, test, expect } from 'bun:test';
import { TIER_NAMES } from '../packages/workflows/src/schemas/model-binding';
import { aliasNameError as engineAliasNameError } from '../packages/workflows/src/model-validation';
import { TIER_ORDER, aliasNameError } from '../packages/web/src/experiments/console/lib/tiers';

const NAMES = [
  ...TIER_NAMES,
  ...TIER_NAMES.map(tier => `@${tier}`),
  '@fast',
  '@planner',
  '@',
  'fast',
  'planner',
  '',
  'Small',
  ' @fast',
];

describe('alias name rule: web copy matches the engine', () => {
  test('web tier list equals the workflows tier names', () => {
    expect([...TIER_ORDER]).toEqual([...TIER_NAMES]);
  });

  for (const name of NAMES) {
    test(JSON.stringify(name), () => {
      expect(aliasNameError(name)).toBe(engineAliasNameError(name));
    });
  }
});
