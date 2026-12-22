import { test } from 'bun:test';

// Reports the parent Claude Code session's keys a test process sees, for test-preload.test.ts.
test('reports the Claude Code session keys', () => {
  const { CLAUDECODE, CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST, CLAUDE_CODE_OAUTH_TOKEN } = process.env;
  console.log(
    JSON.stringify({
      claudeSessionMarkers: {
        CLAUDECODE,
        CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST,
        CLAUDE_CODE_OAUTH_TOKEN,
      },
    })
  );
});
