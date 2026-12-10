import { describe, test, expect } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { trackTempRoots } from '@archon/paths/test-utils';
import { archonCredentialHelperEnv } from '@archon/git/credential-helper-env';
import { isOrgTokenFallbackAllowed, resolveGithubTokenOverrides } from './github-token-policy';

const trackTempRoot = trackTempRoots();

describe('resolveGithubTokenOverrides', () => {
  test('no-op when per-user mode is disabled (solo install)', () => {
    expect(resolveGithubTokenOverrides(false, 'user-1', 'ghu_x', {})).toEqual({});
    // even with no user token and no fallback flag
    expect(resolveGithubTokenOverrides(false, null, null, {})).toEqual({});
  });

  test('no-op for server-initiated runs (no originating userId)', () => {
    expect(resolveGithubTokenOverrides(true, null, null, {})).toEqual({});
    expect(resolveGithubTokenOverrides(true, undefined, 'ghu_x', {})).toEqual({});
  });

  test('injects the user token and clears Copilot and the host enterprise tokens', () => {
    expect(resolveGithubTokenOverrides(true, 'user-1', 'ghu_user', {})).toEqual({
      GH_TOKEN: 'ghu_user',
      GITHUB_TOKEN: 'ghu_user',
      GH_ENTERPRISE_TOKEN: '',
      GITHUB_ENTERPRISE_TOKEN: '',
      COPILOT_GITHUB_TOKEN: '',
      GIT_CONFIG_PARAMETERS: expect.stringContaining("'credential.https://github.com.helper='"),
    });
  });

  test("on an Enterprise Server, a connected user's token goes to the Enterprise keys and that host's helper", () => {
    const env = resolveGithubTokenOverrides(true, 'user-1', 'ghu_user', {
      GITHUB_URL: 'https://github.example.com:8443',
    } as NodeJS.ProcessEnv);
    expect(env).toMatchObject({
      GH_TOKEN: 'ghu_user',
      GH_ENTERPRISE_TOKEN: 'ghu_user',
      GITHUB_ENTERPRISE_TOKEN: 'ghu_user',
      COPILOT_GITHUB_TOKEN: '',
    });
    expect(env.GIT_CONFIG_PARAMETERS).toStartWith(
      "'credential.https://github.example.com:8443.helper=' " +
        "'credential.https://github.example.com:8443.helper=!f() {"
    );
    expect(env.GIT_CONFIG_PARAMETERS).not.toContain('https://github.com');
  });

  test("gives a connected user's git a github.com helper after an inherited scrub, without the token", () => {
    const env = resolveGithubTokenOverrides(true, 'user-1', 'ghu_user', {
      GIT_CONFIG_PARAMETERS: "'core.autocrlf=false' 'credential.helper='",
    } as NodeJS.ProcessEnv);
    expect(env.GIT_CONFIG_PARAMETERS).toStartWith(
      "'core.autocrlf=false' 'credential.helper=' 'credential.https://github.com.helper=' " +
        "'credential.https://github.com.helper=!f() {"
    );
    // The helper reads GH_TOKEN when git runs; the token itself never enters git config.
    expect(env.GIT_CONFIG_PARAMETERS).not.toContain('ghu_user');
  });

  test('scrubs every token and hides stored logins when the user is not connected', () => {
    const env = resolveGithubTokenOverrides(true, 'user-1', null, {});
    expect(env).toEqual({
      GH_TOKEN: '',
      GITHUB_TOKEN: '',
      GH_ENTERPRISE_TOKEN: '',
      GITHUB_ENTERPRISE_TOKEN: '',
      COPILOT_GITHUB_TOKEN: '',
      GH_CONFIG_DIR: expect.stringContaining('archon-gh-scrubbed-'),
      GIT_CONFIG_PARAMETERS: "'credential.helper='",
    });
    // Unique per resolution: a login written into one run's dir never reaches another.
    expect(resolveGithubTokenOverrides(true, 'user-1', null, {}).GH_CONFIG_DIR).not.toBe(
      env.GH_CONFIG_DIR
    );
  });

  test('appends the helper reset after git settings already in the environment', () => {
    const env = resolveGithubTokenOverrides(true, 'user-1', null, {
      GIT_CONFIG_PARAMETERS: "'core.autocrlf=false'",
    } as NodeJS.ProcessEnv);
    expect(env.GIT_CONFIG_PARAMETERS).toBe("'core.autocrlf=false' 'credential.helper='");
  });

  test('keeps the org token when fallback is explicitly enabled', () => {
    const env = { ARCHON_ALLOW_ORG_GITHUB_TOKEN_FALLBACK: 'true' } as NodeJS.ProcessEnv;
    expect(resolveGithubTokenOverrides(true, 'user-1', null, env)).toEqual({});
    const env1 = { ARCHON_ALLOW_ORG_GITHUB_TOKEN_FALLBACK: '1' } as NodeJS.ProcessEnv;
    expect(resolveGithubTokenOverrides(true, 'user-1', null, env1)).toEqual({});
  });
});

/**
 * The scrub against the real tools: a host that has a stored login must not lend it to a
 * scrubbed run. HOME and XDG_CONFIG_HOME point at a fixture so the test never reads the
 * machine's own gh or git login.
 */
describe('a scrubbed run against stored logins', () => {
  function hostWithStoredLogins(): NodeJS.ProcessEnv {
    const home = trackTempRoot(mkdtempSync(join(tmpdir(), 'archon-scrub-home-')));
    const ghConfig = join(home, '.config', 'gh');
    mkdirSync(ghConfig, { recursive: true });
    writeFileSync(
      join(ghConfig, 'hosts.yml'),
      'github.com:\n  oauth_token: gho_hoststoredlogin\n  user: host-operator\n  git_protocol: https\n'
    );
    // A helper that would hand out the host's credential, set the way `gh auth setup-git`
    // (URL-scoped) and a keychain/store helper (generic) are.
    const helper = '!f() { echo username=host-operator; echo password=hostsecret; }; f';
    writeFileSync(
      join(home, '.gitconfig'),
      `[credential]\n\thelper = "${helper}"\n[credential "https://github.com"]\n\thelper = "${helper}"\n`
    );
    const env: NodeJS.ProcessEnv = {
      PATH: process.env.PATH,
      HOME: home,
      XDG_CONFIG_HOME: join(home, '.config'),
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_TERMINAL_PROMPT: '0',
      GH_PROMPT_DISABLED: '1',
      GH_NO_UPDATE_NOTIFIER: '1',
      GH_TOKEN: '',
      GITHUB_TOKEN: '',
    };
    return env;
  }

  const scrubbed = (host: NodeJS.ProcessEnv): NodeJS.ProcessEnv => ({
    ...host,
    ...resolveGithubTokenOverrides(true, 'user-1', null, {}),
  });

  const hasGh = spawnSync('gh', ['--version']).status === 0;
  test.skipIf(!hasGh)('gh reports no login', () => {
    const host = hostWithStoredLogins();
    // The fixture is a real stored login: without the scrub gh uses it.
    const unscrubbed = spawnSync('gh', ['auth', 'token'], { env: host, encoding: 'utf8' });
    expect(unscrubbed.stdout.trim()).toBe('gho_hoststoredlogin');

    const result = spawnSync('gh', ['auth', 'status'], { env: scrubbed(host), encoding: 'utf8' });
    expect(result.status).not.toBe(0);
    expect(`${result.stdout}${result.stderr}`).toContain('not logged in');
  });

  test.skipIf(!hasGh)('gh does not use a host GitHub Enterprise token', () => {
    const host = {
      ...hostWithStoredLogins(),
      GH_HOST: 'ghe.example.invalid',
      GH_ENTERPRISE_TOKEN: 'ghe_host_token',
    };
    // Without the scrub gh would send the host's enterprise token.
    const unscrubbed = spawnSync('gh', ['auth', 'token', '--hostname', 'ghe.example.invalid'], {
      env: host,
      encoding: 'utf8',
    });
    expect(unscrubbed.stdout.trim()).toBe('ghe_host_token');

    const result = spawnSync('gh', ['auth', 'token', '--hostname', 'ghe.example.invalid'], {
      env: scrubbed(host),
      encoding: 'utf8',
    });
    expect(result.status).not.toBe(0);
    expect(result.stdout.trim()).toBe('');
  });

  /** `git credential fill` for github.com, or for another host, with a repo-local bot helper. */
  function fill(env: NodeJS.ProcessEnv, host = 'github.com'): string {
    const repo = trackTempRoot(mkdtempSync(join(tmpdir(), 'archon-scrub-repo-')));
    spawnSync('git', ['init', '-q', repo], { env });
    // Set the way the App installs git-credential-archon in a registered repository.
    spawnSync(
      'git',
      [
        '-C',
        repo,
        'config',
        'credential.https://github.com.helper',
        '!f() { echo username=archon-bot; echo password=botsecret; }; f',
      ],
      { env }
    );
    return spawnSync('git', ['-C', repo, 'credential', 'fill'], {
      env,
      input: `protocol=https\nhost=${host}\n\n`,
      encoding: 'utf8',
    }).stdout;
  }

  const connected = (host: NodeJS.ProcessEnv, token: string): NodeJS.ProcessEnv => ({
    ...host,
    ...resolveGithubTokenOverrides(true, 'user-1', token, host),
  });

  test("git presents a connected user's token, not the host's or the bot's, even after a scrub", () => {
    const host = hostWithStoredLogins();
    for (const inherited of [host, scrubbed(host)]) {
      const filled = fill(connected(inherited, 'ghu_user'));
      expect(filled).toContain('username=x-access-token');
      expect(filled).toContain('password=ghu_user');
      expect(filled).not.toContain('host-operator');
      expect(filled).not.toContain('archon-bot');
    }
    // Other hosts keep their helpers.
    expect(fill(connected(host, 'ghu_user'), 'gitlab.com')).toContain('password=hostsecret');
  });

  test("a connected user's helper with no token falls back to nothing", () => {
    const host = hostWithStoredLogins();
    const env = { ...connected(host, 'ghu_user'), GH_TOKEN: '' };
    const filled = fill(env);
    expect(filled).not.toContain('password=');
  });

  test("a run's git asks Archon's helper by repository path, not the host's login", () => {
    const host = hostWithStoredLogins();
    const helperDir = trackTempRoot(mkdtempSync(join(tmpdir(), "archon-helper-it's-")));
    const helper = join(helperDir, 'git-credential-archon');
    // Answers with the path git asked about, so the test sees useHttpPath forwarded it.
    writeFileSync(
      helper,
      '#!/bin/sh\nwhile IFS== read -r k v; do [ -z "$k" ] && break; [ "$k" = path ] && p=$v; done\n' +
        'echo username=x-access-token; echo "password=archon-$p"\n',
      { mode: 0o755 }
    );
    const env = { ...host, ...archonCredentialHelperEnv(helper, 'none', host) };
    const filled = spawnSync('git', ['credential', 'fill'], {
      env,
      input: 'protocol=https\nhost=github.com\npath=acme/api.git\n\n',
      encoding: 'utf8',
    }).stdout;
    expect(filled).toContain('password=archon-acme/api.git');
    expect(filled).not.toContain('host-operator');
  });

  test("when Archon's helper cannot answer, a run's git falls back to its GH_TOKEN, not the host's login", () => {
    const host = hostWithStoredLogins();
    const env = {
      ...host,
      GH_TOKEN: 'ghs_dispatch',
      ...archonCredentialHelperEnv('/archon/bin/missing-helper', 'installation-token', host),
    };
    const fill = (runEnv: NodeJS.ProcessEnv): string =>
      spawnSync('git', ['credential', 'fill'], {
        env: runEnv,
        input: 'protocol=https\nhost=github.com\npath=acme/api.git\n\n',
        encoding: 'utf8',
      }).stdout;
    const filled = fill(env);
    expect(filled).toContain('password=ghs_dispatch');
    expect(filled).not.toContain('host-operator');
    // A folder run holds no installation token, so an inherited GH_TOKEN is never served.
    const folder = fill({
      ...host,
      GH_TOKEN: 'inherited',
      ...archonCredentialHelperEnv('/archon/bin/missing-helper', 'none', host),
    });
    expect(folder).not.toContain('password=');
  });

  test("after git uses Archon's credential, no host helper stores it", () => {
    // A host helper that records every `store`, set the way the macOS keychain is. It names
    // the file through $HOME: a Windows path in the quoted value would be read as git config
    // escapes (`\a`) and git would reject the whole file.
    const home = trackTempRoot(mkdtempSync(join(tmpdir(), 'archon-store-home-')));
    const stored = join(home, 'stored');
    writeFileSync(
      join(home, '.gitconfig'),
      '[credential]\n\thelper = "!f() { test \\"$1\\" = store && cat > \\"$HOME/stored\\"; exit 0; }; f"\n'
    );
    const host: NodeJS.ProcessEnv = {
      PATH: process.env.PATH,
      HOME: home,
      XDG_CONFIG_HOME: join(home, '.config'),
      GIT_CONFIG_NOSYSTEM: '1',
    };
    // What git does after a push that authenticated with the run's token.
    const approve = (env: NodeJS.ProcessEnv): void => {
      spawnSync('git', ['credential', 'approve'], {
        env,
        input:
          'protocol=https\nhost=github.com\npath=acme/api.git\nusername=x-access-token\npassword=ghs_run\n\n',
      });
    };
    approve(host);
    expect(existsSync(stored)).toBe(true);
    rmSync(stored);

    approve({
      ...host,
      ...archonCredentialHelperEnv('/archon/bin/git-credential-archon', 'installation-token', host),
    });
    expect(existsSync(stored)).toBe(false);
  });

  test('git credential helpers return no password', () => {
    const fill = (env: NodeJS.ProcessEnv): string =>
      spawnSync('git', ['credential', 'fill'], {
        env,
        input: 'protocol=https\nhost=github.com\n\n',
        encoding: 'utf8',
      }).stdout;
    const host = hostWithStoredLogins();
    expect(fill(host)).toContain('password=hostsecret');
    expect(fill(scrubbed(host))).not.toContain('password=');
  });
});

describe('isOrgTokenFallbackAllowed', () => {
  test('true only for "true"/"1"', () => {
    expect(isOrgTokenFallbackAllowed({ ARCHON_ALLOW_ORG_GITHUB_TOKEN_FALLBACK: 'true' })).toBe(
      true
    );
    expect(isOrgTokenFallbackAllowed({ ARCHON_ALLOW_ORG_GITHUB_TOKEN_FALLBACK: '1' })).toBe(true);
    expect(isOrgTokenFallbackAllowed({ ARCHON_ALLOW_ORG_GITHUB_TOKEN_FALLBACK: 'yes' })).toBe(
      false
    );
    expect(isOrgTokenFallbackAllowed({})).toBe(false);
  });
});
