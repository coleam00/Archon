import { describe, expect, test } from 'bun:test';
import {
  removedAdapterNotices,
  removedAdapterReason,
  retiredAdapterNotices,
} from './retired-adapters';

describe('retiredAdapterNotices', () => {
  test('a configured Slack token without an installed plugin names the install command', () => {
    expect(retiredAdapterNotices({ SLACK_BOT_TOKEN: 'xoxb-x' }, new Set())).toEqual([
      {
        id: 'slack',
        command: 'archon plugin add coleam00/Archon/plugins/chat-slack',
        guidance: expect.stringContaining(
          'Docker images provision Slack offline when SLACK_BOT_TOKEN is set'
        ),
      },
    ]);
  });

  test('an installed plugin with the retired id silences the notice', () => {
    expect(retiredAdapterNotices({ SLACK_BOT_TOKEN: 'xoxb-x' }, new Set(['slack']))).toEqual([]);
  });

  test('an install that never configured the adapter gets no notice', () => {
    expect(retiredAdapterNotices({ SLACK_BOT_TOKEN: '' }, new Set())).toEqual([]);
  });
});

describe('removedAdapterNotices', () => {
  test('a configured removed adapter gets a removal notice naming the variable to unset', () => {
    const notices = removedAdapterNotices(
      { TELEGRAM_BOT_TOKEN: '1:x', GITLAB_TOKEN: 'glpat', GITLAB_WEBHOOK_SECRET: 's' },
      new Set()
    );
    expect(notices.map(notice => notice.id)).toEqual(['telegram', 'gitlab']);
    expect(notices[0]?.message).toStartWith(
      'The bundled Telegram adapter was removed from Archon, which now supports only Slack for chat and GitHub for forges. Telegram can come back as a community chat plugin'
    );
    expect(notices[0]?.message).toContain('plugins/chat-slack');
    expect(notices[0]?.message).toEndWith('Unset TELEGRAM_BOT_TOKEN to silence this notice.');
    expect(notices[1]?.message).toContain('plugins/forge-github');
    expect(notices[1]?.message).toEndWith('Unset GITLAB_WEBHOOK_SECRET to silence this notice.');
  });

  test('a forge token alone still authenticates clones and gets no notice', () => {
    expect(
      removedAdapterNotices({ GITLAB_TOKEN: 'glpat', GITEA_TOKEN: 't', GITEA_URL: 'u' }, new Set())
    ).toEqual([]);
  });

  test('a chat plugin installed under the removed id silences its notice', () => {
    expect(removedAdapterNotices({ DISCORD_BOT_TOKEN: 'x' }, new Set(['discord']))).toEqual([]);
  });
});

test('removedAdapterReason names only removed adapters', () => {
  expect(removedAdapterReason('gitea')).toContain('The bundled Gitea adapter was removed');
  expect(removedAdapterReason('slack')).toBeUndefined();
});
