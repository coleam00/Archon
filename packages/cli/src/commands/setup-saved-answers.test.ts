import { describe, expect, it, spyOn } from 'bun:test';
import { readdirSync, readFileSync, writeFileSync } from 'fs';
import { dirname, join } from 'path';
import { parse as parseDotenv } from 'dotenv';
import * as prompts from '@clack/prompts';
import { resolveGitHubMention } from '@archon/core/utils/github-mention';
import { conflictingAnswers, generateEnvContent, mergeScopedEnv, serializeEnv } from './setup-env';
import { BOT_MENTION_QUESTION, GitHubSetupFixture } from './setup-github-fixture';
import { settleSavedAnswers } from './setup-saved-answers';
import type { SetupConfig } from './setup-shared';

describe('conflictingAnswers', () => {
  it('names only differing and excluded saved keys that hold a value', () => {
    const answer = {
      label: 'A',
      entries: [
        ['NEW', 'x'],
        ['SAME', 'x'],
        ['DIFFERENT', 'x'],
        ['BLANK', 'x'],
      ],
      exclusive: ['RIVAL', 'BLANK_RIVAL', 'SAME'],
    } as const;
    const saved = { SAME: ' x ', DIFFERENT: 'y', BLANK: ' ', RIVAL: 'z', BLANK_RIVAL: '' };
    expect(conflictingAnswers([answer], saved)).toEqual([
      { answer, replaces: ['DIFFERENT'], removes: ['RIVAL'] },
    ]);
    expect(conflictingAnswers([answer], { SAME: 'x', BLANK_RIVAL: ' ' })).toEqual([]);
  });
});

describe('settleSavedAnswers for provider credentials', () => {
  const noAI: SetupConfig['ai'] = {
    claude: false,
    codex: false,
    pi: false,
    defaultAssistant: undefined,
  };

  /** The file that results when the operator keeps or replaces everything they are asked about. */
  async function rerun(
    ai: Partial<SetupConfig['ai']>,
    saved: Record<string, string>,
    keep: boolean
  ): Promise<{ env: Record<string, string>; hints: (string | undefined)[] }> {
    const hints: (string | undefined)[] = [];
    const question = spyOn(prompts, 'multiselect').mockImplementation((async (
      options: prompts.MultiSelectOptions<string>
    ) => {
      hints.push(...options.options.map(option => option.hint));
      return keep ? [] : options.initialValues;
    }) as typeof prompts.multiselect);
    try {
      const config = { ai: { ...noAI, ...ai }, platforms: { github: false, slack: false } };
      const decision = await settleSavedAnswers(config, { saved, targetEnvPath: '/x/.env' }, []);
      const merged = mergeScopedEnv(generateEnvContent(config), serializeEnv(saved), decision);
      return { env: parseDotenv(merged.content), hints };
    } finally {
      question.mockRestore();
    }
  }

  const apiKey = { claude: true, claudeAuthType: 'apiKey', claudeApiKey: 'new' } as const;
  const claudeLogin = { claude: true, claudeAuthType: 'global' } as const;

  it.each<{
    ai: Partial<SetupConfig['ai']>;
    saved: Record<string, string>;
    replaced: Record<string, string>;
  }>([
    { ai: apiKey, saved: { CLAUDE_CODE_OAUTH_TOKEN: 'old' }, replaced: { CLAUDE_API_KEY: 'new' } },
    { ai: claudeLogin, saved: { CLAUDE_API_KEY: 'old' }, replaced: {} },
    {
      ai: { pi: true, piApiKeyEnvVar: 'XAI_API_KEY', piApiKey: 'new' },
      saved: { XAI_API_KEY: 'old' },
      replaced: { XAI_API_KEY: 'new' },
    },
    {
      ai: {
        codex: true,
        codexTokens: { idToken: 'i', accessToken: 'a', refreshToken: 'r', accountId: 'n' },
      },
      saved: { ARCHON_CODEX_ID_TOKEN: 'old', ARCHON_CODEX_ACCOUNT_ID: 'n' },
      replaced: {
        ARCHON_CODEX_ID_TOKEN: 'i',
        ARCHON_CODEX_ACCESS_TOKEN: 'a',
        ARCHON_CODEX_REFRESH_TOKEN: 'r',
        ARCHON_CODEX_ACCOUNT_ID: 'n',
      },
    },
  ])('leaves one whole credential when $saved is replaced or kept', async scenario => {
    const { ai, saved, replaced } = scenario;
    const accepted = await rerun(ai, saved, false);
    expect(accepted.hints).toHaveLength(1);
    expect(accepted.env).toEqual({ MAX_CONCURRENT_CONVERSATIONS: '10', ...replaced });
    const kept = await rerun(ai, saved, true);
    expect(kept.env).toEqual({ MAX_CONCURRENT_CONVERSATIONS: '10', ...saved });
  });

  it('names the saved credential a replacement removes', async () => {
    const { hints } = await rerun(apiKey, { CLAUDE_CODE_OAUTH_TOKEN: 'old' }, false);
    expect(hints).toEqual(['removes CLAUDE_CODE_OAUTH_TOKEN']);
  });

  it('writes a chosen default assistant without asking, as config.yaml already has it', async () => {
    const { env, hints } = await rerun(
      { defaultAssistant: 'codex' },
      { DEFAULT_AI_ASSISTANT: 'claude' },
      true
    );
    expect(hints).toEqual([]);
    expect(env.DEFAULT_AI_ASSISTANT).toBe('codex');
  });
});

describe('rerunning the wizard over a saved file', () => {
  const fixture = new GitHubSetupFixture();
  const backups = (): string[] =>
    readdirSync(dirname(fixture.target)).filter(name => name.includes('.archon-backup-'));

  it('offers Add and Update, and says what each keeps', async () => {
    writeFileSync(fixture.target, 'CUSTOM_KEY=keep\n');
    expect(await fixture.run()).toBe(0);
    expect(fixture.setupModeOptions.map(option => option.value)).toEqual(['add', 'update']);
    for (const option of fixture.setupModeOptions) expect(option.hint).toMatch(/keep|kept/i);
  });

  it('Update leaves custom keys and platforms that were not selected alone', async () => {
    fixture.authMode = 'pat';
    const original = serializeEnv({
      GITHUB_TOKEN: 'old-token',
      GH_TOKEN: 'old-token',
      WEBHOOK_SECRET: 'old-webhook',
      SLACK_BOT_TOKEN: 'xoxb-old-slack',
      SLACK_APP_TOKEN: 'xapp-old-slack',
      CUSTOM_KEY: 'keep',
    });
    writeFileSync(fixture.target, original);
    expect(await fixture.run()).toBe(0);
    expect(fixture.read()).toMatchObject({
      GITHUB_TOKEN: fixture.pat,
      GH_TOKEN: fixture.pat,
      SLACK_BOT_TOKEN: 'xoxb-old-slack',
      SLACK_APP_TOKEN: 'xapp-old-slack',
      CUSTOM_KEY: 'keep',
    });
    expect(backups()).toHaveLength(1);
    expect(readFileSync(join(dirname(fixture.target), backups()[0]), 'utf8')).toBe(original);
  });

  it.each([false, true])('settles new Slack answers (kept=%j)', async kept => {
    fixture.platforms = ['slack'];
    fixture.keepSaved = kept ? ['Slack tokens', 'Slack allowed users'] : [];
    writeFileSync(
      fixture.target,
      'SLACK_BOT_TOKEN=xoxb-old\nSLACK_APP_TOKEN=xapp-old\nSLACK_ALLOWED_USER_IDS=U111\n'
    );
    expect(await fixture.run()).toBe(0);
    expect(fixture.replaceOptions).toHaveLength(2);
    expect(fixture.read()).toMatchObject(
      kept
        ? {
            SLACK_BOT_TOKEN: 'xoxb-old',
            SLACK_APP_TOKEN: 'xapp-old',
            SLACK_ALLOWED_USER_IDS: 'U111',
          }
        : {
            SLACK_BOT_TOKEN: 'xoxb-new-slack',
            SLACK_APP_TOKEN: 'xapp-new-slack',
            SLACK_ALLOWED_USER_IDS: 'U222',
          }
    );
    const shown = fixture.output.join('\n');
    for (const secret of ['xoxb-old', 'xapp-old', 'xoxb-new-slack', 'xapp-new-slack'])
      expect(shown).not.toContain(secret);
  });

  it('keeps saved settings when their questions are left empty or declined', async () => {
    fixture.allowedUsers = '   ';
    fixture.appSlug = '';
    const saved = {
      GITHUB_APP_ID: fixture.appId,
      GITHUB_APP_PRIVATE_KEY_PATH: fixture.keyPath,
      GITHUB_APP_SLUG: 'saved-app',
      WEBHOOK_SECRET: fixture.webhookSecret,
      GITHUB_ALLOWED_USERS: 'alice',
      GITHUB_BOT_MENTION: 'helper',
    };
    writeFileSync(fixture.target, serializeEnv(saved));
    expect(await fixture.run()).toBe(0);
    expect(fixture.replaceOptions).toBeUndefined();
    expect(fixture.read()).toMatchObject(saved);
    const shown = fixture.output.join('\n');
    expect(shown).toContain('leave empty to keep the saved list');
    expect(shown).toContain('leave empty to keep the saved one');
  });

  it('cancelling the replace question changes nothing', async () => {
    fixture.keepSaved = prompts.CANCEL_SYMBOL;
    fixture.allowedUsers = 'bob';
    const original = 'GITHUB_ALLOWED_USERS=alice\n';
    writeFileSync(fixture.target, original);
    expect(await fixture.run()).toBe(0);
    expect(fixture.replaceOptions).toHaveLength(1);
    expect(readFileSync(fixture.target, 'utf8')).toBe(original);
    expect(backups()).toEqual([]);
  });

  it('announces a generated webhook secret when none is saved', async () => {
    fixture.authMode = 'pat';
    expect(await fixture.run()).toBe(0);
    expect(fixture.read().WEBHOOK_SECRET).toHaveLength(64);
    expect(fixture.output.join('\n')).toContain('Generated webhook secret');
  });

  it.each([
    { env: 'BOT_DISPLAY_NAME=Acme\n', current: 'Acme' },
    { env: 'GITHUB_BOT_MENTION=helper\nBOT_DISPLAY_NAME=Acme\n', current: 'helper' },
    { env: '', current: 'FromConfig' },
  ])('names @$current as the current mention and applies a typed one', async scenario => {
    writeFileSync(join(dirname(fixture.target), 'config.yaml'), 'botName: FromConfig\n');
    writeFileSync(fixture.target, scenario.env);
    fixture.botMention = 'archon';
    expect(await fixture.run()).toBe(0);
    expect(fixture.output.find(line => line.startsWith(BOT_MENTION_QUESTION))).toContain(
      `@${scenario.current}.`
    );
    expect(resolveGitHubMention(fixture.read(), 'FromConfig')).toBe('archon');
  });
});
