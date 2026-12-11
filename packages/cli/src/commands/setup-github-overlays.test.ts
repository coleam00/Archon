import { describe, it, expect, spyOn } from 'bun:test';
import { existsSync, readFileSync, writeFileSync, readdirSync } from 'fs';
import { join, dirname } from 'path';

import {
  GITHUB_APP_CREDENTIAL_KEYS,
  GITHUB_PAT_KEYS,
  selectGitHubAuthMode,
} from '@archon/core/utils/github-auth-mode';
import { loadGitHubAppConfig } from '@archon/core/github-auth/config';

import { serializeEnv, resolveScopedEnvPath } from './setup-env';
import * as prompts from '@clack/prompts';

import { parse as parseDotenv } from 'dotenv';
import { GitHubSetupFixture } from './setup-github-fixture';

describe('GitHub setup wizard', () => {
  const fixture = new GitHubSetupFixture();
  const blankAppCases = (['add', 'update', 'fresh'] as const).flatMap(mode =>
    [false, true].flatMap(force =>
      (['path', 'inline'] as const).flatMap(source =>
        ['', '   '].flatMap(blank =>
          ['GITHUB_APP_SLUG', 'GITHUB_APP_INSTALLATION_ID'].map(key => ({
            mode,
            force,
            source,
            blank,
            key,
          }))
        )
      )
    )
  );

  it.each(blankAppCases)(
    'handles a blank App overlay $key in the home env ($mode, $source, force=$force, blank="$blank")',
    async scenario => {
      fixture.setupMode = scenario.mode;
      fixture.keySource = scenario.source;
      fixture.appSlug = '';
      writeFileSync(
        fixture.target,
        serializeEnv({ [scenario.key]: scenario.blank, CUSTOM_KEY: 'keep' })
      );
      expect(await fixture.run(scenario.force)).toBe(0);
      expect(loadGitHubAppConfig(fixture.read())).toMatchObject({
        appId: '123',
        privateKey: fixture.privateKey,
        slug: 'archon',
      });
      if (!scenario.force) expect(fixture.read().CUSTOM_KEY).toBe('keep');
    }
  );

  it.each(['GITHUB_APP_SLUG', 'GITHUB_APP_INSTALLATION_ID'])(
    'Add removes selected blank %s even when GitHub collection is skipped',
    async key => {
      fixture.setupMode = 'add';
      writeFileSync(
        fixture.target,
        serializeEnv({
          GITHUB_APP_ID: '123',
          GITHUB_APP_PRIVATE_KEY_PATH: fixture.keyPath,
          WEBHOOK_SECRET: fixture.webhookSecret,
          [key]: '   ',
        })
      );
      const platforms = spyOn(prompts, 'multiselect').mockResolvedValue([]);
      try {
        expect(await fixture.run()).toBe(0);
        expect(loadGitHubAppConfig(fixture.read())).toMatchObject({
          appId: '123',
          slug: 'archon',
          privateKey: fixture.privateKey,
        });
        expect(fixture.read()[key]).toBeUndefined();
      } finally {
        platforms.mockRestore();
      }
    }
  );

  it.each(['path', 'inline'] as const)(
    'rejects a project WEBHOOK_SECRET blank disabling a proposed home App (%s)',
    async source => {
      fixture.keySource = source;
      const otherPath = resolveScopedEnvPath('project', fixture.root);
      const original = serializeEnv({ WEBHOOK_SECRET: '' });
      writeFileSync(otherPath, original);
      expect(await fixture.run()).toBe(1);
      expect(existsSync(fixture.target)).toBe(false);
      expect(readFileSync(otherPath, 'utf8')).toBe(original);
    }
  );

  const effectivePatCases = GITHUB_APP_CREDENTIAL_KEYS.flatMap(key =>
    (['add', 'update', 'fresh'] as const).map(mode => ({ key, mode }))
  );

  it.each(effectivePatCases)(
    'preserves effective PAT over an inherited $key blanked in the home env ($mode)',
    async scenario => {
      fixture.setupMode = scenario.mode;
      const inheritedEnv = {
        [scenario.key]:
          scenario.key === 'GITHUB_APP_PRIVATE_KEY'
            ? fixture.privateKey
            : scenario.key === 'GITHUB_APP_PRIVATE_KEY_PATH'
              ? fixture.keyPath
              : '123',
      };
      const savedPat = {
        GITHUB_TOKEN: fixture.pat,
        WEBHOOK_SECRET: fixture.webhookSecret,
        CUSTOM_KEY: 'keep',
      };
      const projectPath = resolveScopedEnvPath('project', fixture.root);
      writeFileSync(
        fixture.target,
        serializeEnv({
          ...savedPat,
          GITHUB_APP_ID: '',
          GITHUB_APP_PRIVATE_KEY: '',
          GITHUB_APP_PRIVATE_KEY_PATH: '',
        })
      );
      writeFileSync(projectPath, serializeEnv(savedPat));
      const original = readFileSync(fixture.target, 'utf8');
      const projectOriginal = readFileSync(projectPath, 'utf8');
      const platforms = spyOn(prompts, 'multiselect').mockResolvedValue([]);
      try {
        fixture.inheritedEnv = inheritedEnv;
        expect(await fixture.run()).toBe(0);
        const effective = {
          ...inheritedEnv,
          ...fixture.read(),
          ...parseDotenv(readFileSync(projectPath, 'utf8')),
        };
        expect(selectGitHubAuthMode(effective).kind).toBe('pat');
        expect(loadGitHubAppConfig(effective)).toBeNull();
        expect(effective.GITHUB_TOKEN).toBe(fixture.pat);
        expect(effective.CUSTOM_KEY).toBe('keep');
        expect(readFileSync(projectPath, 'utf8')).toBe(projectOriginal);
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

  it.each([false, true])(
    'previews a PAT switch from the startup environment (inherited PAT=%j)',
    async inheritedPat => {
      const original = serializeEnv({
        GITHUB_TOKEN: fixture.pat,
        WEBHOOK_SECRET: fixture.webhookSecret,
      });
      writeFileSync(fixture.target, original);
      fixture.inheritedEnv = inheritedPat ? { GITHUB_TOKEN: fixture.pat } : {};
      expect(await fixture.run()).toBe(inheritedPat ? 1 : 0);
      if (inheritedPat) {
        expect(readFileSync(fixture.target, 'utf8')).toBe(original);
        expect(readdirSync(dirname(fixture.target))).toEqual(['.env']);
      } else {
        const effective = { ...fixture.inheritedEnv, ...fixture.read() };
        expect(selectGitHubAuthMode(effective).kind).toBe('app');
        expect(loadGitHubAppConfig(effective)).toMatchObject({
          appId: '123',
          privateKey: fixture.privateKey,
        });
      }
    }
  );

  it.each([...GITHUB_PAT_KEYS])(
    'rejects inherited %s beside a proposed App before writing',
    async key => {
      fixture.inheritedEnv = { [key]: fixture.pat };
      expect(await fixture.run()).toBe(1);
      expect(existsSync(fixture.target)).toBe(false);
    }
  );

  // A checkout whose `.env` holds a token hands it to the test process from the repository
  // root, where Bun loads that file; the tests above must not read it as an inherited PAT.
  it('writes an App whatever token the process environment holds', async () => {
    const prior = process.env.GITHUB_TOKEN;
    process.env.GITHUB_TOKEN = 'ghp_ambient_token';
    try {
      expect(await fixture.run()).toBe(0);
      expect(loadGitHubAppConfig(fixture.read())).toMatchObject({
        appId: '123',
        privateKey: fixture.privateKey,
      });
    } finally {
      if (prior === undefined) delete process.env.GITHUB_TOKEN;
      else process.env.GITHUB_TOKEN = prior;
    }
  });
});
