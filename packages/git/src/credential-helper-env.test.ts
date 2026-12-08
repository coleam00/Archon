import { describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { trackTempRoots } from '@archon/paths/test-utils';
import { engineGitEnv } from './credential-helper-env';
import { execFileAsync } from './exec';

const trackTempRoot = trackTempRoots();

describe("Archon's own git", () => {
  /** A host whose global config has a helper that records every `store`, as the keychain does. */
  function hostWithStoringHelper(): { env: NodeJS.ProcessEnv; stored: string } {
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
    };
    return { env, stored };
  }

  // What git does after a fetch or push that authenticated with an installation token.
  const approve = (env: NodeJS.ProcessEnv): Promise<unknown> =>
    execFileAsync('git', ['credential', 'approve'], {
      env,
      input:
        'protocol=https\nhost=github.com\npath=acme/api.git\nusername=x-access-token\npassword=ghs_engine\n\n',
    });

  test('in App mode, no inherited helper stores the token it used', async () => {
    const { env, stored } = hostWithStoringHelper();
    await approve(env);
    expect(existsSync(stored)).toBe(true);
    rmSync(stored);

    await approve({ ...env, ARCHON_GIT_CREDENTIAL: 'engine.placeholder', ARCHON_PORT: '3090' });
    expect(existsSync(stored)).toBe(false);
  });

  test('outside App mode its env is left as the caller gave it', () => {
    const env = { PATH: '/bin', ARCHON_PORT: '3090' };
    expect(engineGitEnv(env)).toBe(env);
    const noPort = { PATH: '/bin', ARCHON_GIT_CREDENTIAL: 'engine.placeholder' };
    expect(engineGitEnv(noPort)).toBe(noPort);
  });

  test("in App mode it asks Archon's helper, and no other, for the GitHub host", () => {
    const env = engineGitEnv({
      GIT_CONFIG_PARAMETERS: "'core.autocrlf=false'",
      ARCHON_GIT_CREDENTIAL: 'engine.placeholder',
      ARCHON_PORT: '3090',
      GITHUB_URL: '',
    });
    expect(env.GIT_CONFIG_PARAMETERS).toStartWith(
      "'core.autocrlf=false' 'credential.https://github.com.helper=' 'credential.https://github.com.helper=!"
    );
    expect(env.GIT_CONFIG_PARAMETERS).toContain('git-credential-archon');
  });
});
