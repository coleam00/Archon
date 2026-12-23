import { beforeEach, expect, test } from 'bun:test';
import {
  acceptsResultCards,
  clearPlatformPolicies,
  getRegisteredPlatformPolicies,
  retainsWorkspace,
  setPlatformPolicies,
} from '@archon/core/platforms/registry';
import { defaultPlatformPolicies } from './platform-policies';

beforeEach(clearPlatformPolicies);

test('default policies are valid and register the host surfaces and GitHub', () => {
  setPlatformPolicies(defaultPlatformPolicies);
  expect(getRegisteredPlatformPolicies()).toEqual([
    { id: 'cli', workspaceRetention: 'age-based', resultCards: false },
    { id: 'web', workspaceRetention: 'age-based' },
    { id: 'api', workspaceRetention: 'age-based', resultCards: false },
    { id: 'github', workspaceRetention: 'age-based' },
  ]);
  expect(retainsWorkspace('github')).toBe(false);
  expect(acceptsResultCards('cli')).toBe(false);
  expect(acceptsResultCards('api')).toBe(false);
  expect(acceptsResultCards('web')).toBe(true);
  expect(acceptsResultCards('github')).toBe(true);
});
