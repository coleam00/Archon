import { describe, it, expect, spyOn } from 'bun:test';
import { existsSync, readFileSync, mkdtempSync, symlinkSync, writeFileSync } from 'fs';
import { join, dirname, relative, resolve } from 'path';
import { homedir } from 'os';
import { generateKeyPairSync } from 'node:crypto';

import {
  GITHUB_APP_CREDENTIAL_KEYS,
  GITHUB_PAT_KEYS,
  selectGitHubAuthMode,
} from '@archon/core/utils/github-auth-mode';
import { loadGitHubAppConfig } from '@archon/core/github-auth/config';
import { setupCommand } from './setup';
import { generateWebhookSecret } from './setup-github';
import { checkExistingConfig, serializeEnv, resolveScopedEnvPath } from './setup-env';
import { GITHUB_APP_KEYS } from '@archon/paths/github-token-env';
import * as prompts from '@clack/prompts';
import { removeTempTree } from '@archon/paths/test-utils';

import { BOT_MENTION_QUESTION, GitHubSetupFixture } from './setup-github-fixture';

describe('generateWebhookSecret', () => {
  it('should generate a 64-character hex string', () => {
    const secret = generateWebhookSecret();

    expect(secret).toHaveLength(64);
    expect(/^[0-9a-f]+$/.test(secret)).toBe(true);
  });

  it('should generate unique secrets each time', () => {
    const secret1 = generateWebhookSecret();
    const secret2 = generateWebhookSecret();

    expect(secret1).not.toBe(secret2);
  });
});

describe('GitHub setup wizard', () => {
  const fixture = new GitHubSetupFixture();
  function expectSavedAuthentication(
    env: ReturnType<GitHubSetupFixture['read']>,
    mode: GitHubSetupFixture['authMode'],
    force: boolean
  ) {
    expect(selectGitHubAuthMode(env).kind).toBe(mode);
    if (mode === 'app') {
      expect(loadGitHubAppConfig(env)).toMatchObject({
        appId: force ? '123' : '999',
        privateKey: fixture.privateKey,
      });
      expect(env.GITHUB_TOKEN).toBeUndefined();
      expect(env.GH_TOKEN).toBeUndefined();
    } else {
      expect(env.GITHUB_TOKEN).toBe(force ? fixture.pat : 'old-token');
    }
  }
  type AddCase = {
    existing: string;
    existingEnv: Record<string, string>;
    selected: string;
    prompts: string[];
    saved: Record<string, string>;
  };
  it.each<AddCase>([
    {
      existing: 'GitHub',
      existingEnv: { GITHUB_TOKEN: 'old-token', WEBHOOK_SECRET: 'old-webhook' },
      selected: 'slack',
      prompts: ['Enter your Slack Bot Token (xoxb-...):', 'Enter your Slack App Token (xapp-...):'],
      saved: {
        GITHUB_TOKEN: 'old-token',
        WEBHOOK_SECRET: 'old-webhook',
        SLACK_BOT_TOKEN: 'xoxb-new-slack',
        SLACK_APP_TOKEN: 'xapp-new-slack',
      },
    },
    {
      existing: 'Slack',
      existingEnv: { SLACK_BOT_TOKEN: 'xoxb-old-slack', SLACK_APP_TOKEN: 'xapp-old-slack' },
      selected: 'github',
      prompts: ['GitHub webhook secret:'],
      saved: {
        GITHUB_APP_ID: '123',
        SLACK_BOT_TOKEN: 'xoxb-old-slack',
        SLACK_APP_TOKEN: 'xapp-old-slack',
      },
    },
  ])(
    'Add keeps existing $existing credentials and prompts only for the newly selected connection',
    async ({ existing, existingEnv, selected, prompts: expectedPrompts, saved }) => {
      fixture.setupMode = 'add';
      writeFileSync(fixture.target, serializeEnv(existingEnv));
      const platforms = spyOn(prompts, 'multiselect').mockResolvedValue([selected]);
      try {
        expect(await fixture.run()).toBe(0);
        expect(fixture.passwordMessages).toEqual(expectedPrompts);
        expect(fixture.read()).toMatchObject(saved);
        expect(fixture.output.find(message => message.startsWith('Claude:'))).toContain(
          `Platforms: ${existing}`
        );
        expect(fixture.output.find(message => message.startsWith('AI:'))).toContain(
          'Platforms: GitHub, Slack'
        );
      } finally {
        platforms.mockRestore();
      }
    }
  );

  it.each([
    ['home', 'app', true],
    ['home', 'pat', true],
    ['project', 'pat', true],
    ['home', 'app', false],
    ['home', 'pat', false],
    ['project', 'pat', false],
  ] as const)(
    'Add in %s with %s and force=%j keeps every reported platform authenticated',
    async (selectedScope, selectedMode, force) => {
      fixture.scope = selectedScope;
      fixture.target = resolveScopedEnvPath(fixture.scope, fixture.root);
      fixture.setupMode = 'add';
      fixture.authMode = selectedMode;
      const original = serializeEnv({
        ...(fixture.authMode === 'app'
          ? { GITHUB_APP_ID: '999', GITHUB_APP_PRIVATE_KEY_PATH: fixture.keyPath }
          : { GITHUB_TOKEN: 'old-token' }),
        WEBHOOK_SECRET: 'old-webhook',
        SLACK_BOT_TOKEN: 'xoxb-old-slack',
        SLACK_APP_TOKEN: 'xapp-old-slack',
        SLACK_ALLOWED_USER_IDS: 'U111',
        CUSTOM_KEY: 'keep',
      });
      writeFileSync(fixture.target, original);
      expect(checkExistingConfig(fixture.target)?.platforms).toEqual({
        github: true,
        slack: true,
      });
      const platforms = spyOn(prompts, 'multiselect').mockResolvedValue([]);
      try {
        expect(await fixture.run(force)).toBe(0);
        expect(fixture.passwordMessages.includes('Enter your Slack Bot Token (xoxb-...):')).toBe(
          force
        );
        expect(fixture.passwordMessages.includes('Enter your Slack App Token (xapp-...):')).toBe(
          force
        );
        const env = fixture.read();
        expectSavedAuthentication(env, selectedMode, force);
        expect(env.WEBHOOK_SECRET).toBeTruthy();
        expect(env.SLACK_BOT_TOKEN).toBe(force ? 'xoxb-new-slack' : 'xoxb-old-slack');
        expect(env.SLACK_APP_TOKEN).toBe(force ? 'xapp-new-slack' : 'xapp-old-slack');
        expect(env.SLACK_ALLOWED_USER_IDS).toBe(force ? 'U222' : 'U111');
        if (force) expect(env.CUSTOM_KEY).toBeUndefined();
        else expect(env.CUSTOM_KEY).toBe('keep');
        expect(fixture.output.find(message => message.startsWith('AI:'))).toContain(
          'Platforms: GitHub, Slack'
        );
        for (const value of [
          env.WEBHOOK_SECRET,
          env.SLACK_BOT_TOKEN,
          env.SLACK_APP_TOKEN,
          fixture.privateKey,
        ]) {
          if (value) expect(fixture.output.join('\n')).not.toContain(value);
        }
        const backups = Array.from(
          new Bun.Glob('.env.archon-backup-*').scanSync(dirname(fixture.target))
        );
        expect(backups).toHaveLength(1);
        expect(readFileSync(join(dirname(fixture.target), backups[0]), 'utf8')).toBe(original);
      } finally {
        platforms.mockRestore();
      }
    }
  );

  it.each(['0', '-1', 'abc', '1.2', '   '])(
    'rejects invalid App ID %j before writing',
    async value => {
      fixture.appId = value;
      expect(await fixture.run()).toBe(0);
      expect(fixture.inputValidation).toEqual(['Enter a positive decimal App ID']);
      expect(existsSync(fixture.target)).toBe(false);
    }
  );

  it('rejects a whitespace webhook secret before writing', async () => {
    fixture.webhookSecret = '   ';
    expect(await fixture.run()).toBe(0);
    expect(fixture.inputValidation).toEqual([
      undefined,
      'Enter the secret configured on your GitHub App',
    ]);
    expect(existsSync(fixture.target)).toBe(false);
  });

  it.each([
    ['app', 'GH_TOKEN', ''],
    ['app', 'GITHUB_TOKEN', ''],
    ...GITHUB_APP_KEYS.map(key => ['pat', key, ''] as const),
    ['pat', 'GITHUB_APP_CLIENT_ID', 'Iv1.old'],
    ['pat', 'GITHUB_APP_SLUG', 'old-app'],
    ['pat', 'GITHUB_APP_INSTALLATION_ID', '999'],
  ] as const)('preserves %s credentials with inactive %s=%j', async (mode, key, value) => {
    fixture.authMode = mode;
    const original = serializeEnv({
      ...(mode === 'app'
        ? { GITHUB_APP_ID: '999', GITHUB_APP_PRIVATE_KEY_PATH: fixture.keyPath }
        : { GITHUB_TOKEN: 'old-token' }),
      [key]: value,
      WEBHOOK_SECRET: 'old-webhook',
      CUSTOM_KEY: 'keep',
    });
    writeFileSync(fixture.target, original);
    fixture.switchAnswer = false;
    fixture.keepSaved = ['GitHub App credentials', 'GitHub token'];
    expect(await fixture.run()).toBe(0);
    expect(fixture.output).not.toContain(
      'Setup cancelled. Existing configuration was not changed.'
    );
    const env = fixture.read();
    expect(selectGitHubAuthMode(env).kind).toBe(mode);
    expect(env.WEBHOOK_SECRET).toBe('old-webhook');
    expect(env.CUSTOM_KEY).toBe('keep');
    if (mode === 'app') {
      expect(loadGitHubAppConfig(env)).toMatchObject({
        appId: '999',
        privateKey: fixture.privateKey,
      });
      expect(env.GITHUB_TOKEN).toBeUndefined();
      expect(env.GH_TOKEN).toBeUndefined();
    } else {
      expect(env.GITHUB_TOKEN).toBe('old-token');
      expect(loadGitHubAppConfig(env)).toBeNull();
    }
    const backups = Array.from(
      new Bun.Glob('.env.archon-backup-*').scanSync(dirname(fixture.target))
    );
    expect(backups).toHaveLength(1);
    expect(readFileSync(join(dirname(fixture.target), backups[0]), 'utf8')).toBe(original);
  });

  it.each(GITHUB_PAT_KEYS.flatMap(patKey => GITHUB_APP_CREDENTIAL_KEYS.map(key => [patKey, key])))(
    'rejects %s beside partial %s in Add and workflow loading',
    async (patKey, key) => {
      fixture.setupMode = 'add';
      const env = {
        [patKey]: fixture.pat,
        WEBHOOK_SECRET: fixture.webhookSecret,
        [key]: 'partial',
      };
      expect(() => loadGitHubAppConfig(env)).toThrow(`PAT mode (${patKey})`);
      const original = serializeEnv(env);
      writeFileSync(fixture.target, original);
      const platforms = spyOn(prompts, 'multiselect').mockResolvedValue([]);
      try {
        expect(await fixture.run()).toBe(1);
        expect(readFileSync(fixture.target, 'utf8')).toBe(original);
        expect(
          Array.from(new Bun.Glob('.env.archon-backup-*').scanSync(dirname(fixture.target)))
        ).toEqual([]);
      } finally {
        platforms.mockRestore();
      }
    }
  );

  it.each(['home', 'project'] as const)(
    'refuses a project env the loader refuses before writing at %s scope',
    async selectedScope => {
      fixture.scope = selectedScope;
      fixture.target = resolveScopedEnvPath(fixture.scope, fixture.root);
      const projectPath = resolveScopedEnvPath('project', fixture.root);
      const original = 'GITHUB_APP_SLUG=\nCUSTOM_KEY=keep\n';
      writeFileSync(projectPath, original);
      expect(await fixture.run()).toBe(1);
      expect(readFileSync(projectPath, 'utf8')).toBe(original);
      expect(existsSync(resolveScopedEnvPath('home', fixture.root))).toBe(false);
      expect(fixture.output.join('\n')).toContain(`${projectPath} sets GITHUB_APP_SLUG`);
    }
  );

  it('writes the App at a repo path whose .archon/.env is the install env, reached through a link', async () => {
    // The loader reads that file once, as the install's, so setup refuses nothing there.
    const linkedRoot = join(fixture.root, 'linked-root');
    symlinkSync(fixture.root, linkedRoot, 'junction');
    process.env.ARCHON_HOME = join(linkedRoot, '.archon');
    fixture.target = join(fixture.root, '.archon', '.env');
    writeFileSync(
      fixture.target,
      `GITHUB_APP_ID=999\nGITHUB_APP_PRIVATE_KEY_PATH=${fixture.keyPath}\nCUSTOM_KEY=keep\n`
    );
    expect(await fixture.run()).toBe(0);
    const env = fixture.read();
    expect(env.GITHUB_APP_ID).toBe('123');
    expect(env.CUSTOM_KEY).toBe('keep');
  });

  it('project scope collects a PAT without offering App mode', async () => {
    fixture.scope = 'project';
    fixture.target = resolveScopedEnvPath(fixture.scope, fixture.root);
    expect(await fixture.run()).toBe(0);
    expect(fixture.initialAuthMode).toBeUndefined();
    const env = fixture.read();
    expect(env.GITHUB_TOKEN).toBe(fixture.pat);
    expect(Object.keys(env).filter(key => key.startsWith('GITHUB_APP_'))).toEqual([]);
  });

  it.each(['path', 'inline'] as const)(
    'writes a fresh App using %s without PAT keys or secret output',
    async source => {
      fixture.keySource = source;
      expect(await fixture.run()).toBe(0);
      const env = fixture.read();
      expect(fixture.keyValidation).toEqual([undefined]);
      expect(fixture.inputValidation).toEqual([undefined, undefined]);
      expect(env.GITHUB_TOKEN).toBeUndefined();
      expect(env.GH_TOKEN).toBeUndefined();
      expect(env.WEBHOOK_SECRET).toBe(fixture.webhookSecret);
      expect(loadGitHubAppConfig(env)).toMatchObject({
        appId: '123',
        slug: 'fixture-app',
        privateKey: fixture.privateKey,
      });
      const messages = fixture.output.join('\n');
      expect(messages).toContain('adapters/github-app-setup');
      expect(messages).not.toContain(fixture.webhookSecret);
      expect(messages).not.toContain(fixture.privateKey);
      expect(existsSync(resolveScopedEnvPath('project', fixture.root))).toBe(false);
    }
  );

  it('loads fresh App configuration when the optional slug is unanswered', async () => {
    fixture.appSlug = '';
    expect(await fixture.run()).toBe(0);
    expect(loadGitHubAppConfig(fixture.read())?.slug).toBe('archon');
  });

  it.each(['home', 'relative'] as const)(
    'validates and stores the absolute private key path from a %s path',
    async form => {
      const homeRoot =
        form === 'home' ? mkdtempSync(join(homedir(), 'archon-setup-key-')) : undefined;
      const absolutePath = homeRoot ? join(homeRoot, 'app.pem') : fixture.keyPath;
      writeFileSync(absolutePath, fixture.privateKey);
      try {
        fixture.keyPath =
          form === 'home'
            ? `  ~/${relative(homedir(), absolutePath)}  `
            : `  ${relative(process.cwd(), absolutePath)}  `;
        expect(await fixture.run()).toBe(0);
        expect(fixture.keyValidation).toEqual([undefined]);
        expect(fixture.read().GITHUB_APP_PRIVATE_KEY_PATH).toBe(resolve(absolutePath));
        expect(loadGitHubAppConfig(fixture.read())?.privateKey).toBe(fixture.privateKey);
      } finally {
        if (homeRoot) await removeTempTree(homeRoot);
      }
    }
  );

  it.each([...GITHUB_APP_CREDENTIAL_KEYS])(
    'rejects a PAT proposal when the startup environment carries %s',
    async key => {
      fixture.authMode = 'pat';
      const inheritedEnv = {
        [key]:
          key === 'GITHUB_APP_PRIVATE_KEY'
            ? fixture.privateKey
            : key === 'GITHUB_APP_PRIVATE_KEY_PATH'
              ? fixture.keyPath
              : '123',
      };
      expect(
        await setupCommand({
          repoPath: fixture.root,
          scope: fixture.scope,
          providers: [],
          inheritedEnv,
        })
      ).toBe(1);
      expect(existsSync(fixture.target)).toBe(false);
    }
  );

  // Either token name alone keeps PAT mode on, so only blanking both disables it.
  it.each([{ keys: [...GITHUB_PAT_KEYS] }, { keys: ['WEBHOOK_SECRET'] }])(
    'rejects a home PAT proposal disabled by a blank project $keys',
    async ({ keys }) => {
      fixture.authMode = 'pat';
      fixture.scope = 'home';
      fixture.target = resolveScopedEnvPath(fixture.scope, fixture.root);
      const projectPath = resolveScopedEnvPath('project', fixture.root);
      const original = serializeEnv(Object.fromEntries(keys.map(key => [key, ''])));
      writeFileSync(projectPath, original);
      expect(await fixture.run()).toBe(1);
      expect(existsSync(fixture.target)).toBe(false);
      expect(readFileSync(projectPath, 'utf8')).toBe(original);
    }
  );

  it.each(['app', 'pat'] as const)(
    '%s setup persists the selected allowlist and permits an explicitly empty list',
    async mode => {
      fixture.authMode = mode;
      fixture.allowedUsers = 'Alice,bob';
      expect(await fixture.run()).toBe(0);
      expect(fixture.read().GITHUB_ALLOWED_USERS).toBe('Alice,bob');
      fixture.allowedUsers = '';
      expect(await fixture.run(true)).toBe(0);
      expect(fixture.read().GITHUB_ALLOWED_USERS).toBeUndefined();
    }
  );

  it.each(['app', 'pat'] as const)(
    '%s setup writes a custom mention, and no mention or bot name when it is declined',
    async mode => {
      fixture.authMode = mode;
      fixture.botMention = 'acme-helper';
      expect(await fixture.run()).toBe(0);
      expect(fixture.read().GITHUB_BOT_MENTION).toBe('acme-helper');
      fixture.botMention = undefined;
      expect(await fixture.run(true)).toBe(0);
      expect(fixture.read().GITHUB_BOT_MENTION).toBeUndefined();
      expect(fixture.read().BOT_DISPLAY_NAME).toBeUndefined();
    }
  );

  it('asks for no mention when GitHub is not selected', async () => {
    fixture.botMention = 'acme-helper';
    const platforms = spyOn(prompts, 'multiselect').mockResolvedValue(['slack']);
    try {
      expect(await fixture.run()).toBe(0);
      expect(prompts.confirm).not.toHaveBeenCalledWith(
        expect.objectContaining({ message: expect.stringContaining(BOT_MENTION_QUESTION) })
      );
      expect(fixture.read().SLACK_BOT_TOKEN).toBe('xoxb-new-slack');
      expect(fixture.read().GITHUB_BOT_MENTION).toBeUndefined();
    } finally {
      platforms.mockRestore();
    }
  });

  it('keeps a BOT_DISPLAY_NAME saved by an earlier setup when the mention is declined', async () => {
    writeFileSync(fixture.target, 'BOT_DISPLAY_NAME=Acme\n');
    expect(await fixture.run()).toBe(0);
    expect(fixture.read().BOT_DISPLAY_NAME).toBe('Acme');
    expect(fixture.read().GITHUB_BOT_MENTION).toBeUndefined();
  });

  it.each([true, false])(
    'App reruns replace an existing allowlist and mention unless the operator keeps them (kept=%j)',
    async kept => {
      fixture.allowedUsers = 'new-user';
      fixture.botMention = 'new-bot';
      fixture.keepSaved = kept ? ['GitHub allowed users', 'GitHub @mention'] : [];
      writeFileSync(
        fixture.target,
        'GITHUB_ALLOWED_USERS=existing-user\nGITHUB_BOT_MENTION=existing-bot\n'
      );
      expect(await fixture.run()).toBe(0);
      expect(fixture.replaceOptions).toHaveLength(2);
      expect(fixture.read().GITHUB_ALLOWED_USERS).toBe(kept ? 'existing-user' : 'new-user');
      expect(fixture.read().GITHUB_BOT_MENTION).toBe(kept ? 'existing-bot' : 'new-bot');
    }
  );

  it('cancelling the App allowlist prompt leaves the env file untouched', async () => {
    fixture.allowedUsers = prompts.CANCEL_SYMBOL;
    const original = 'CUSTOM_KEY=keep\n';
    writeFileSync(fixture.target, original);
    expect(await fixture.run()).toBe(0);
    expect(readFileSync(fixture.target, 'utf8')).toBe(original);
    expect(fixture.output).toContain('Setup cancelled.');
    expect(
      Array.from(new Bun.Glob('.env.archon-backup-*').scanSync(dirname(fixture.target)))
    ).toEqual([]);
  });

  it.each([
    ['"', 'fresh'],
    ["'", 'fresh'],
    ['`', 'fresh'],
    ['"', 'force'],
    ["'", 'force'],
    ['`', 'force'],
    ['"', 'merge'],
    ["'", 'merge'],
    ['`', 'merge'],
  ] as const)(
    'preserves a %s mixed-quote App secret and mention on %s writes',
    async (quote, path) => {
      fixture.webhookSecret =
        quote + ['"', "'", '`'].filter(q => q !== quote).join('middle') + 'tail';
      fixture.botMention = 'Bot' + quote;
      if (path !== 'fresh') writeFileSync(fixture.target, 'CUSTOM_KEY=keep\n');
      expect(await fixture.run(path === 'force')).toBe(0);
      const env = fixture.read();
      expect(env.WEBHOOK_SECRET).toBe(fixture.webhookSecret);
      expect(env.GITHUB_BOT_MENTION).toBe(fixture.botMention);
      expect(selectGitHubAuthMode(env).kind).toBe('app');
      expect(env.GITHUB_TOKEN).toBeUndefined();
      expect(env.GH_TOKEN).toBeUndefined();
      if (path === 'merge') expect(env.CUSTOM_KEY).toBe('keep');
      else expect(env.CUSTOM_KEY).toBeUndefined();
      expect(fixture.output.join('\n')).not.toContain(fixture.webhookSecret);
    }
  );

  it('rejects an unrepresentable complete env document before writing or reporting success', async () => {
    fixture.webhookSecret = '\"single\'back`tick';
    fixture.botMention = '\'name`end"';
    expect(await fixture.run()).toBe(1);
    expect(existsSync(fixture.target)).toBe(false);
    const messages = fixture.output.join('\n');
    expect(messages).toContain('Cannot serialize env without changing its values');
    expect(messages).not.toContain('Configuration written');
    expect(messages).not.toContain(fixture.webhookSecret);
  });

  it('writes an App webhook secret containing every quote delimiter', async () => {
    fixture.webhookSecret = '\"single\'back`tick';
    expect(await fixture.run()).toBe(0);
    expect(fixture.read().WEBHOOK_SECRET).toBe(fixture.webhookSecret);
    expect(selectGitHubAuthMode(fixture.read()).kind).toBe('app');
    expect(fixture.output.join('\n')).not.toContain(fixture.webhookSecret);
  });

  it.each(['path', 'inline'] as const)(
    'rejects an EC private key from %s before writing env',
    async source => {
      fixture.keySource = source;
      fixture.keyPem = generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
        .privateKey.export({ type: 'pkcs8', format: 'pem' })
        .toString();
      writeFileSync(fixture.keyPath, fixture.keyPem);
      expect(await fixture.run()).toBe(0);
      expect(fixture.keyValidation).toEqual(['Use an RSA PEM private key']);
      expect(existsSync(fixture.target)).toBe(false);
      expect(fixture.output).toContain('Setup cancelled.');
    }
  );

  it.each(['PAT', 'dual'] as const)(
    'confirms a %s to App switch, backs up and preserves unrelated values',
    async prior => {
      const original =
        `GITHUB_TOKEN=${fixture.pat}\nGH_TOKEN=${fixture.pat}\nWEBHOOK_SECRET=old-webhook\nCUSTOM_KEY=keep\nCUSTOM_PATH='C:\\new folder\\custom'\n` +
        (prior === 'dual'
          ? 'GITHUB_APP_ID=999\nGITHUB_APP_PRIVATE_KEY_PATH=/old.pem\nGITHUB_APP_INSTALLATION_ID=456\n'
          : '');
      writeFileSync(fixture.target, original);
      expect(await fixture.run()).toBe(0);
      expect(fixture.read()).toMatchObject({
        GITHUB_APP_ID: '123',
        CUSTOM_KEY: 'keep',
        CUSTOM_PATH: String.raw`C:\new folder\custom`,
        WEBHOOK_SECRET: fixture.webhookSecret,
      });
      expect(fixture.read().GITHUB_TOKEN).toBeUndefined();
      expect(fixture.read().GH_TOKEN).toBeUndefined();
      expect(fixture.read().GITHUB_APP_INSTALLATION_ID).toBeUndefined();
      expect(loadGitHubAppConfig(fixture.read())).toMatchObject({
        appId: '123',
        privateKey: fixture.privateKey,
      });
      const backups = Array.from(
        new Bun.Glob('.env.archon-backup-*').scanSync(dirname(fixture.target))
      );
      expect(backups).toHaveLength(1);
      expect(readFileSync(join(dirname(fixture.target), backups[0]), 'utf8')).toBe(original);
    }
  );

  it.each<typeof fixture.switchAnswer>([false, prompts.CANCEL_SYMBOL])(
    'leaves the target untouched when switching is declined or cancelled (%s)',
    async answer => {
      fixture.switchAnswer = answer;
      const original = `GITHUB_TOKEN=${fixture.pat}\nCUSTOM_KEY=keep\n`;
      writeFileSync(fixture.target, original);
      expect(await fixture.run()).toBe(0);
      expect(readFileSync(fixture.target, 'utf8')).toBe(original);
      expect(
        Array.from(new Bun.Glob('.env.archon-backup-*').scanSync(dirname(fixture.target)))
      ).toHaveLength(0);
    }
  );

  it.each(['replace', 'keep', 'force'] as const)(
    'same-mode App rerun with the saved credentials: %s',
    async choice => {
      writeFileSync(
        fixture.target,
        `GITHUB_APP_ID=999\nGITHUB_APP_PRIVATE_KEY_PATH=${fixture.keyPath}\nGITHUB_APP_INSTALLATION_ID=456\nWEBHOOK_SECRET=old-webhook\nCUSTOM_KEY=keep\n`
      );
      fixture.switchAnswer = false;
      fixture.keepSaved = choice === 'keep' ? ['GitHub App credentials'] : [];
      expect(checkExistingConfig(fixture.target)?.platforms.github).toBe(true);
      expect(await fixture.run(choice === 'force')).toBe(0);
      const env = fixture.read();
      const kept = choice === 'keep';
      expect(env.GITHUB_APP_ID).toBe(kept ? '999' : '123');
      expect(env.WEBHOOK_SECRET).toBe(kept ? 'old-webhook' : fixture.webhookSecret);
      // The slug and installation belong to one App, so neither App gets the other's.
      const owned = ['GITHUB_APP_SLUG', 'GITHUB_APP_INSTALLATION_ID'].filter(key => env[key]);
      expect(owned).toEqual([kept ? 'GITHUB_APP_INSTALLATION_ID' : 'GITHUB_APP_SLUG']);
      if (choice === 'force') {
        expect(env.CUSTOM_KEY).toBeUndefined();
        expect(fixture.replaceOptions).toBeUndefined();
      } else {
        expect(env.CUSTOM_KEY).toBe('keep');
        expect(fixture.replaceOptions).toEqual([
          expect.objectContaining({
            label: 'GitHub App credentials',
            hint: 'replaces GITHUB_APP_ID, WEBHOOK_SECRET; removes GITHUB_APP_INSTALLATION_ID',
          }),
        ]);
      }
    }
  );

  const keySources = ['path', 'inline'] as const;
  it.each(
    keySources.flatMap(savedSource =>
      keySources.flatMap(typedSource =>
        ['999', '123'].flatMap(appId =>
          [true, false].map(kept => ({ savedSource, typedSource, appId, kept }))
        )
      )
    )
  )(
    'a same-mode rerun leaves one effective App key ($savedSource saved, $typedSource typed, App $appId, kept=$kept)',
    async ({ savedSource, typedSource, appId, kept }) => {
      const oldKey = generateKeyPairSync('rsa', { modulusLength: 2048 })
        .privateKey.export({ type: 'pkcs8', format: 'pem' })
        .toString();
      const oldPath = join(fixture.root, 'old.pem');
      writeFileSync(oldPath, oldKey);
      writeFileSync(
        fixture.target,
        serializeEnv({
          GITHUB_APP_ID: '999',
          ...(savedSource === 'path'
            ? { GITHUB_APP_PRIVATE_KEY_PATH: oldPath }
            : { GITHUB_APP_PRIVATE_KEY: oldKey }),
        })
      );
      fixture.appId = appId;
      fixture.keySource = typedSource;
      fixture.keepSaved = kept ? ['GitHub App credentials'] : [];
      expect(await fixture.run()).toBe(0);
      const env = fixture.read();
      expect(loadGitHubAppConfig(env)).toMatchObject({
        appId: kept ? '999' : appId,
        privateKey: kept ? oldKey : fixture.privateKey,
      });
      const activeSource = kept ? savedSource : typedSource;
      expect(
        ['GITHUB_APP_PRIVATE_KEY', 'GITHUB_APP_PRIVATE_KEY_PATH'].filter(key => env[key])
      ).toEqual([
        activeSource === 'path' ? 'GITHUB_APP_PRIVATE_KEY_PATH' : 'GITHUB_APP_PRIVATE_KEY',
      ]);
      const shown = fixture.output.join('\n');
      for (const secret of [oldKey, fixture.privateKey, fixture.webhookSecret])
        expect(shown).not.toContain(secret.trim());
    }
  );

  it.each([
    ['GITHUB_APP_SLUG', 'old-app'],
    ['GITHUB_APP_INSTALLATION_ID', '999'],
    ['GITHUB_APP_CLIENT_ID', 'Iv1.old'],
    ['GITHUB_APP_ID', '999'],
    ['GITHUB_APP_PRIVATE_KEY_PATH', 'path'],
    ['GITHUB_APP_PRIVATE_KEY', 'inline'],
  ])('Add collects usable App authentication when only %s exists', async (key, value) => {
    fixture.setupMode = 'add';
    const original = serializeEnv({
      [key]: value === 'path' ? '/stale.pem' : value === 'inline' ? fixture.privateKey : value,
      CUSTOM_KEY: 'keep',
    });
    writeFileSync(fixture.target, original);
    expect(checkExistingConfig(fixture.target)?.platforms.github).toBe(false);
    if (['GITHUB_APP_ID', 'GITHUB_APP_PRIVATE_KEY_PATH', 'GITHUB_APP_PRIVATE_KEY'].includes(key)) {
      fixture.switchAnswer = false;
      expect(await fixture.run()).toBe(0);
      expect(readFileSync(fixture.target, 'utf8')).toBe(original);
      fixture.switchAnswer = true;
    }
    expect(await fixture.run()).toBe(0);
    expect(loadGitHubAppConfig(fixture.read())).toMatchObject({
      appId: '123',
      privateKey: fixture.privateKey,
    });
    expect(fixture.read().GITHUB_APP_PRIVATE_KEY_PATH).toBe(fixture.keyPath);
    expect(fixture.read().GITHUB_APP_PRIVATE_KEY).toBeUndefined();
    expect(fixture.read().CUSTOM_KEY).toBe('keep');
    const backups = Array.from(
      new Bun.Glob('.env.archon-backup-*').scanSync(dirname(fixture.target))
    );
    expect(backups).toHaveLength(1);
    expect(readFileSync(join(dirname(fixture.target), backups[0]), 'utf8')).toBe(original);
  });

  it.each(['home', 'project'] as const)(
    'refuses conflicting credentials in the other scope when writing %s',
    async selectedScope => {
      fixture.scope = selectedScope;
      fixture.target = resolveScopedEnvPath(fixture.scope, fixture.root);
      const other = resolveScopedEnvPath(
        fixture.scope === 'home' ? 'project' : 'home',
        fixture.root
      );
      // App mode is written only at home scope, so the project file never holds App keys.
      const cases =
        selectedScope === 'home'
          ? ([
              ['app', `GITHUB_TOKEN=${fixture.pat}\n`],
              ['app', `GH_TOKEN=${fixture.pat}\n`],
            ] as const)
          : ([
              ['pat', `GITHUB_APP_ID=999\nGITHUB_APP_PRIVATE_KEY_PATH=${fixture.keyPath}\n`],
            ] as const);
      for (const [selectedMode, opposite] of cases) {
        fixture.authMode = selectedMode;
        for (const force of [false, true]) {
          writeFileSync(fixture.target, 'CUSTOM_KEY=keep\n');
          writeFileSync(other, opposite);
          expect(await fixture.run(force)).toBe(1);
          expect(readFileSync(fixture.target, 'utf8')).toBe('CUSTOM_KEY=keep\n');
          expect(readFileSync(other, 'utf8')).toBe(opposite);
          expect(fixture.output.join('\n')).toContain(other);
          expect(
            Array.from(new Bun.Glob('.env.archon-backup-*').scanSync(join(fixture.root, '.archon')))
          ).toHaveLength(0);
          expect(
            Array.from(new Bun.Glob('.env.archon-backup-*').scanSync(join(fixture.root, 'home')))
          ).toHaveLength(0);
        }
      }
    }
  );
});
