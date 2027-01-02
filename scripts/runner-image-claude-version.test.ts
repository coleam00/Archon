import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const DOCKERFILE = 'packages/isolation/docker/runner.Dockerfile';

test('the runner image installs the Claude Code version of the installed Agent SDK', () => {
  const root = resolve(import.meta.dir, '..');
  const dockerfile = readFileSync(resolve(root, DOCKERFILE), 'utf8');
  const pins = [...dockerfile.matchAll(/^ARG CLAUDE_VERSION=(\S+)$/gm)];
  expect(pins).toHaveLength(1);

  const manifest = Bun.resolveSync(
    '@anthropic-ai/claude-agent-sdk/package.json',
    resolve(root, 'packages/providers')
  );
  const sdk: { claudeCodeVersion?: string } = JSON.parse(readFileSync(manifest, 'utf8'));
  if (!sdk.claudeCodeVersion) throw new Error(`${manifest} has no claudeCodeVersion`);

  expect(
    pins[0][1],
    `Set ARG CLAUDE_VERSION=${sdk.claudeCodeVersion} in ${DOCKERFILE}, the version the installed Agent SDK needs`
  ).toBe(sdk.claudeCodeVersion);
});
