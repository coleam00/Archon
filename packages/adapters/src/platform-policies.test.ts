import { beforeEach, expect, test } from 'bun:test';
import {
  clearPlatformPolicies,
  getRegisteredPlatformPolicies,
  retainsWorkspace,
  setPlatformPolicies,
} from '@archon/core/platforms/registry';
import { bundledPlatformPolicies, defaultPlatformPolicies } from './platform-policies';

beforeEach(clearPlatformPolicies);

test('bundled policies are valid and keep existing retention and streaming defaults', () => {
  setPlatformPolicies(bundledPlatformPolicies);
  expect(getRegisteredPlatformPolicies()).toEqual([
    { id: 'github', workspaceRetention: 'age-based' },
  ]);
  expect(retainsWorkspace('github')).toBe(false);
});

test('default policies include the host surfaces before bundled platforms', () => {
  setPlatformPolicies(defaultPlatformPolicies);
  expect(getRegisteredPlatformPolicies()).toEqual([
    { id: 'cli', workspaceRetention: 'age-based' },
    { id: 'web', workspaceRetention: 'age-based' },
    { id: 'api', workspaceRetention: 'age-based' },
    ...bundledPlatformPolicies,
  ]);
});
