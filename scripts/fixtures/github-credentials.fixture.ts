import { test } from 'bun:test';
import {
  GH_DOTCOM_TOKEN_KEYS,
  GH_ENTERPRISE_TOKEN_KEYS,
  GITHUB_APP_CREDENTIAL_KEYS,
} from '@archon/paths/github-token-env';

// Reports the GitHub credentials a test process sees, for test-preload.test.ts.
test('reports the GitHub credential keys', () => {
  const keys = [
    ...GITHUB_APP_CREDENTIAL_KEYS,
    ...GH_DOTCOM_TOKEN_KEYS,
    ...GH_ENTERPRISE_TOKEN_KEYS,
  ];
  console.log(
    JSON.stringify({
      githubCredentials: Object.fromEntries(keys.map(key => [key, process.env[key] ?? null])),
    })
  );
});
