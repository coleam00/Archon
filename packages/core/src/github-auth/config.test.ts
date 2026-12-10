// @archon-test-isolated
import { describe, test, expect } from 'bun:test';
import { redactCredentialValues } from '@archon/paths/credential-redaction';
import { GITHUB_APP_KEYS } from '@archon/paths/github-token-env';
import {
  isPerUserGitHubEnabled,
  loadGitHubAppConfig,
  loadDeviceFlowConfig,
  assertEncryptionKeyAtBoot,
  resolveGitHubTokenFromEnv,
} from './config';

const VALID_KEY = 'a'.repeat(64);

describe('github-auth/config', () => {
  test.each([
    [{ GITHUB_TOKEN: 'github-token', GH_TOKEN: 'gh-token' }, 'gh-token'],
    [{ GH_TOKEN: 'gh-token' }, 'gh-token'],
    [{ GITHUB_TOKEN: 'github-token' }, 'github-token'],
    [{}, undefined],
    [{ GH_TOKEN: '', GITHUB_TOKEN: 'github-token' }, 'github-token'],
    [{ GH_TOKEN: 'gh-token', GITHUB_TOKEN: '' }, 'gh-token'],
    [{ GH_TOKEN: '', GITHUB_TOKEN: '' }, undefined],
  ])('resolves GH_TOKEN before GITHUB_TOKEN: %j', (env, expected) => {
    expect(resolveGitHubTokenFromEnv(env)).toBe(expected);
  });

  test('the selected PAT stays masked after it leaves the env it came from', () => {
    const env: NodeJS.ProcessEnv = { GH_TOKEN: 'selected-pat-value-9753' };
    resolveGitHubTokenFromEnv(env);
    delete env.GH_TOKEN;
    expect(redactCredentialValues('push selected-pat-value-9753')).toBe('push [REDACTED]');
  });

  describe('isPerUserGitHubEnabled', () => {
    test('true only when both GITHUB_APP_ID and TOKEN_ENCRYPTION_KEY are set', () => {
      expect(isPerUserGitHubEnabled({ GITHUB_APP_ID: '1', TOKEN_ENCRYPTION_KEY: VALID_KEY })).toBe(
        true
      );
    });

    test('false when GITHUB_APP_ID is missing', () => {
      expect(isPerUserGitHubEnabled({ TOKEN_ENCRYPTION_KEY: VALID_KEY })).toBe(false);
    });

    test('false when TOKEN_ENCRYPTION_KEY is missing', () => {
      expect(isPerUserGitHubEnabled({ GITHUB_APP_ID: '1' })).toBe(false);
    });

    test('false when both are missing', () => {
      expect(isPerUserGitHubEnabled({})).toBe(false);
    });
  });

  describe('loadDeviceFlowConfig', () => {
    test('returns the trimmed client id', () => {
      expect(loadDeviceFlowConfig({ GITHUB_APP_CLIENT_ID: '  Iv1.abc  ' })).toEqual({
        clientId: 'Iv1.abc',
      });
    });

    test('throws an actionable error when GITHUB_APP_CLIENT_ID is absent', () => {
      expect(() => loadDeviceFlowConfig({})).toThrow(/GITHUB_APP_CLIENT_ID is required/);
    });

    test('throws when GITHUB_APP_CLIENT_ID is blank', () => {
      expect(() => loadDeviceFlowConfig({ GITHUB_APP_CLIENT_ID: '   ' })).toThrow(
        /GITHUB_APP_CLIENT_ID is required/
      );
    });
  });

  describe('assertEncryptionKeyAtBoot', () => {
    test('no-op when per-user GitHub is disabled, even with a malformed key', () => {
      expect(() => assertEncryptionKeyAtBoot({ TOKEN_ENCRYPTION_KEY: 'short' })).not.toThrow();
    });

    test('passes when enabled with a valid 64-hex key', () => {
      expect(() =>
        assertEncryptionKeyAtBoot({ GITHUB_APP_ID: '1', TOKEN_ENCRYPTION_KEY: VALID_KEY })
      ).not.toThrow();
    });

    test('throws when enabled with a malformed key', () => {
      expect(() =>
        assertEncryptionKeyAtBoot({ GITHUB_APP_ID: '1', TOKEN_ENCRYPTION_KEY: 'short' })
      ).toThrow(/64-character hex/);
    });
  });
});

describe('GITHUB_APP_KEYS', () => {
  // The env loader refuses these keys outside the install env, so the list must name every
  // App key runtime authentication reads. A proxy records the reads, whatever their syntax.
  test('names every App env key runtime authentication reads', () => {
    const readKeys = new Set<string>();
    const recording = (values: NodeJS.ProcessEnv): NodeJS.ProcessEnv =>
      new Proxy(values, {
        get(target, key) {
          if (typeof key === 'string' && key.startsWith('GITHUB_APP_')) readKeys.add(key);
          return Reflect.get(target, key);
        },
      });
    // No usable key, so every key source is tried before the load fails.
    expect(() => loadGitHubAppConfig(recording({ GITHUB_APP_ID: '1' }))).toThrow();
    isPerUserGitHubEnabled(recording({}));
    expect(() => loadDeviceFlowConfig(recording({}))).toThrow();
    expect([...readKeys].sort()).toEqual([...GITHUB_APP_KEYS].sort());
  });
});
