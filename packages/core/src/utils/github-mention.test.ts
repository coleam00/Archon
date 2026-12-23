import { expect, test } from 'bun:test';
import { resolveGitHubMention } from './github-mention';

test.each([
  [{ GITHUB_BOT_MENTION: 'helper', BOT_DISPLAY_NAME: 'Acme' }, 'helper'],
  [{ GITHUB_BOT_MENTION: '', BOT_DISPLAY_NAME: 'Acme' }, 'Acme'],
  [{}, 'FromConfig'],
])('%j answers to %s', (env, mention) => {
  expect(resolveGitHubMention(env, 'FromConfig')).toBe(mention);
});
