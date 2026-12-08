import { describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { trackTempRoots } from '@archon/paths/test-utils';
import {
  archonCredentialHelperPath,
  credentialHelperCommand,
  engineGitEnv,
  forgetArchonHelperCheckouts,
} from './credential-helper-env';

const trackTempRoot = trackTempRoots();

describe("Archon's own git in an App-mode server", () => {
  /** A host whose global config has a helper that records every `store`, as the keychain does. */
  function host(): { env: NodeJS.ProcessEnv; stored: string } {
    const home = trackTempRoot(mkdtempSync(join(tmpdir(), 'archon-engine-git-home-')));
    const stored = join(home, 'stored');
    writeFileSync(
      join(home, '.gitconfig'),
      `[credential]\n\thelper = "!f() { test \\"$1\\" = store && cat > '${stored}'; exit 0; }; f"\n`
    );
    const env: NodeJS.ProcessEnv = {
      PATH: process.env.PATH,
      HOME: home,
      USERPROFILE: home,
      XDG_CONFIG_HOME: join(home, '.config'),
      GIT_CONFIG_NOSYSTEM: '1',
      GITHUB_URL: '',
      ARCHON_GIT_CREDENTIAL: 'engine.placeholder',
      ARCHON_PORT: '3090',
    };
    return { env, stored };
  }

  /** A checkout, with Archon's helper registered for the GitHub host as a managed clone has. */
  function checkout(env: NodeJS.ProcessEnv, managed: boolean): string {
    const repo = trackTempRoot(mkdtempSync(join(tmpdir(), 'archon-engine-git-repo-')));
    spawnSync('git', ['init', '-q', repo], { env });
    if (managed) {
      const helper = credentialHelperCommand(archonCredentialHelperPath());
      spawnSync('git', ['-C', repo, 'config', 'credential.https://github.com.helper', helper], {
        env,
      });
    }
    return repo;
  }

  // What git does after a fetch or push that authenticated: offer the credential to every helper.
  const approve = (env: NodeJS.ProcessEnv, cwd: string): void => {
    spawnSync('git', ['credential', 'approve'], {
      cwd,
      env,
      input:
        'protocol=https\nhost=github.com\npath=acme/api.git\nusername=x-access-token\npassword=ghs_engine\n\n',
    });
  };

  test("a remote command in a managed clone asks Archon's helper only, so nothing stores the token", async () => {
    const { env, stored } = host();
    const repo = checkout(env, true);
    approve(env, repo);
    expect(existsSync(stored)).toBe(true); // without the reset, the host helper stores it

    const fetchEnv = await engineGitEnv(['fetch', 'origin'], { cwd: repo, env });
    expect(fetchEnv.GIT_CONFIG_PARAMETERS).toStartWith("'credential.https://github.com.helper='");
    const pushEnv = await engineGitEnv(['-C', repo, 'push', 'origin', 'main'], { env });
    expect(pushEnv.GIT_CONFIG_PARAMETERS).toBe(fetchEnv.GIT_CONFIG_PARAMETERS);

    rmSync(stored);
    approve(fetchEnv, repo);
    expect(existsSync(stored)).toBe(false);
  });

  test("a checkout without Archon's helper keeps the operator's own credentials until Archon registers it", async () => {
    const { env } = host();
    const repo = checkout(env, false);
    expect(await engineGitEnv(['fetch', 'origin'], { cwd: repo, env })).toBe(env);

    const helper = credentialHelperCommand(archonCredentialHelperPath());
    spawnSync('git', ['-C', repo, 'config', 'credential.https://github.com.helper', helper], {
      env,
    });
    // The answer is cached per checkout until a registration says otherwise.
    expect(await engineGitEnv(['fetch', 'origin'], { cwd: repo, env })).toBe(env);
    forgetArchonHelperCheckouts();
    const after = await engineGitEnv(['fetch', 'origin'], { cwd: repo, env });
    expect(after.GIT_CONFIG_PARAMETERS).toStartWith("'credential.https://github.com.helper='");
  });

  test('any command in a managed clone gets the reset; git outside App mode keeps its env', async () => {
    const { env } = host();
    const repo = checkout(env, true);
    const status = await engineGitEnv(['status'], { cwd: repo, env });
    expect(status.GIT_CONFIG_PARAMETERS).toStartWith("'credential.https://github.com.helper='");
    const submodule = await engineGitEnv(['-c', 'x.y=z', 'submodule', 'update'], {
      cwd: repo,
      env,
    });
    expect(submodule.GIT_CONFIG_PARAMETERS).toBe(status.GIT_CONFIG_PARAMETERS);
    const pat = { ...env, ARCHON_GIT_CREDENTIAL: undefined };
    expect(await engineGitEnv(['fetch', 'origin'], { cwd: repo, env: pat })).toBe(pat);
  });
});
