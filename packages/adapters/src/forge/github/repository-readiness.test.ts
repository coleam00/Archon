/**
 * Repository readiness: what the adapter decides around a webhook's checkout. It chooses between
 * clone and sync, orders overlapping webhooks, and words a failed clone. Core owns the clone,
 * stubbed here; `repository-readiness.integration.test.ts` runs both with real git.
 *
 * `setupAppRepository` is stubbed for the whole file: the real one installs the credential
 * helper into `~/.archon/bin/` (#2305).
 */
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  mock,
  spyOn,
  test,
} from 'bun:test';
import { tmpdir } from 'node:os';
import { access, mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Codebase } from '@archon/core';
import type { GitError } from '@archon/git';
import { trackTempRoots } from '@archon/paths/test-utils';

const mockSyncRepository = mock<typeof import('@archon/git')['syncRepository']>(async () => ({
  ok: true,
  value: undefined,
}));

const git = await import('@archon/git');
mock.module('@archon/git', () => ({
  ...git,
  syncRepository: mockSyncRepository,
  addSafeDirectory: mock(async () => undefined),
  findRepoRoot: mock(async () => null),
}));

import * as forgeAuth from '@archon/core/handlers/forge-auth';
import * as managedCheckout from '@archon/core/handlers/managed-checkout';
import * as codebaseDb from '@archon/core/db/codebases';
import { ensureRepoReady, type ReadinessAuth } from './repository-readiness';

let cloneMissingCheckout: ReturnType<typeof spyOn<typeof managedCheckout, 'cloneMissingCheckout'>>;
let setupAppRepository: ReturnType<typeof spyOn<typeof forgeAuth, 'setupAppRepository'>>;

beforeAll(() => {
  cloneMissingCheckout = spyOn(managedCheckout, 'cloneMissingCheckout');
  setupAppRepository = spyOn(forgeAuth, 'setupAppRepository');
});

afterAll(() => {
  cloneMissingCheckout.mockRestore();
  setupAppRepository.mockRestore();
});

const trackRoot = trackTempRoots();
let root: string;

beforeEach(async () => {
  root = trackRoot(await mkdtemp(join(tmpdir(), 'github-readiness-')));
  cloneMissingCheckout.mockReset();
  cloneMissingCheckout.mockImplementation(placeCheckout);
  setupAppRepository.mockReset();
  setupAppRepository.mockResolvedValue(undefined);
  mockSyncRepository.mockReset();
  mockSyncRepository.mockResolvedValue({ ok: true, value: undefined });
});

/** Core's clone as readiness sees it: the project's checkout is there when it returns. */
async function placeCheckout(_codebases: unknown, project: Codebase): Promise<Codebase> {
  await mkdir(join(project.default_cwd, '.git'), { recursive: true });
  return project;
}

function project(repo = 'repo'): Codebase {
  return {
    id: repo,
    kind: 'repo',
    name: `owner/${repo}`,
    repository_url: `https://github.com/owner/${repo}`,
    default_cwd: join(root, repo),
    storage_key: null,
    default_branch: null,
    ai_assistant_type: null,
    commands: {},
    created_at: new Date(),
    updated_at: new Date(),
  };
}

const pat: ReadinessAuth = { kind: 'pat' };
const app = {
  kind: 'app',
  provider: { getInstallationToken: async () => 'ghs_token' },
} satisfies ReadinessAuth;

function ready(
  codebase: Codebase,
  { auth = pat, shouldSync = false, webUrl = 'https://github.com' } = {}
): Promise<void> {
  const repo = codebase.name.replace('owner/', '');
  return ensureRepoReady(webUrl, auth, 'owner', repo, 'main', codebase, shouldSync);
}

describe('a missing checkout', () => {
  test.each([
    { auth: pat, options: {} },
    { auth: app, options: { githubAppAuth: app.provider } },
  ])(
    'is cloned from the configured GitHub web URL with $auth.kind credentials',
    async ({ auth, options }) => {
      const codebase = project();
      await ready(codebase, { auth, webUrl: 'https://ghe.example', shouldSync: true });
      expect(cloneMissingCheckout.mock.calls).toEqual([
        [codebaseDb, codebase, 'https://ghe.example/owner/repo.git', options],
      ]);
      expect(mockSyncRepository).not.toHaveBeenCalled();
    }
  );

  test('of another repository is ready while the first clone is held', async () => {
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    cloneMissingCheckout.mockImplementationOnce(async (codebases, codebase) => {
      entered.resolve();
      await release.promise;
      return placeCheckout(codebases, codebase);
    });
    const first = ready(project('first'));
    try {
      await entered.promise;
      // Behind the held first clone this would time out.
      await ready(project('second'));
      await expect(access(join(root, 'first', '.git'))).rejects.toMatchObject({ code: 'ENOENT' });
    } finally {
      release.resolve();
      await first;
    }
  });

  test.each([false, true])(
    'is cloned once for overlapping webhooks, and again when the first clone fails: %s',
    async firstFails => {
      const entered = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      cloneMissingCheckout.mockImplementationOnce(async (codebases, codebase) => {
        entered.resolve();
        await release.promise;
        if (firstFails) throw new Error('first clone failed');
        return placeCheckout(codebases, codebase);
      });
      const codebase = project();
      const results = Promise.allSettled([ready(codebase), ready(codebase)]);
      try {
        await entered.promise;
        // Give the second webhook time to reach the clone if readiness is unordered.
        await Bun.sleep(50);
        expect(cloneMissingCheckout).toHaveBeenCalledTimes(1);
      } finally {
        release.resolve();
      }
      expect((await results).map(({ status }) => status)).toEqual([
        firstFails ? 'rejected' : 'fulfilled',
        'fulfilled',
      ]);
      expect(cloneMissingCheckout).toHaveBeenCalledTimes(firstFails ? 2 : 1);
    }
  );

  describe('whose clone GitHub denies', () => {
    const saved = { GH_TOKEN: process.env.GH_TOKEN, GITHUB_TOKEN: process.env.GITHUB_TOKEN };
    beforeEach(() => {
      cloneMissingCheckout.mockRejectedValue(
        new managedCheckout.RepositoryCloneError('denied', {
          code: 'permission_denied',
          path: 'url',
        })
      );
    });
    afterEach(() => {
      for (const key of ['GH_TOKEN', 'GITHUB_TOKEN'] as const) {
        if (saved[key] === undefined) delete process.env[key];
        else process.env[key] = saved[key];
      }
    });

    // The denial names the variable whose token Git received; token-hygiene.test.ts proves the value stays out.
    test.each([
      { GH_TOKEN: 'ghp_gh_only', GITHUB_TOKEN: '', key: 'GH_TOKEN' },
      { GH_TOKEN: 'ghp_gh_both', GITHUB_TOKEN: 'ghp_github_both', key: 'GH_TOKEN' },
      { GH_TOKEN: '', GITHUB_TOKEN: 'ghp_github_only', key: 'GITHUB_TOKEN' },
    ])('names $key, the key that supplied the token', async ({ key, ...env }) => {
      Object.assign(process.env, env);
      await expect(ready(project())).rejects.toThrow(
        `Authentication failed for owner/repo. Check ${key} permissions.`
      );
    });

    test('names the App permission in App mode', async () => {
      await expect(ready(project(), { auth: app })).rejects.toThrow('Contents:Read permission');
    });
  });

  test('that core refuses or cannot get a token for rejects with that error', async () => {
    const { AppNotInstalledError } = await import('@archon/core');
    const refusal = new AppNotInstalledError('owner', 'repo', 'archon-test');
    cloneMissingCheckout.mockRejectedValue(refusal);
    await expect(ready(project(), { auth: app })).rejects.toBe(refusal);
  });
});

describe('an existing checkout', () => {
  test('is synced when shouldSync is true', async () => {
    const codebase = project();
    await placeCheckout(undefined, codebase);
    await ready(codebase, { shouldSync: true });
    expect(mockSyncRepository.mock.calls.map(String)).toEqual([`${codebase.default_cwd},main`]);
    expect(cloneMissingCheckout).not.toHaveBeenCalled();
  });

  test.each(['directory', 'file'])(
    'with a .git %s is reused when shouldSync is false',
    async metadata => {
      const codebase = project();
      if (metadata === 'directory') await placeCheckout(undefined, codebase);
      else {
        await mkdir(codebase.default_cwd);
        await writeFile(join(codebase.default_cwd, '.git'), 'gitdir: /external/git-directory');
      }
      await ready(codebase);
      expect(mockSyncRepository).not.toHaveBeenCalled();
      expect(cloneMissingCheckout).not.toHaveBeenCalled();
      await access(join(codebase.default_cwd, '.git'));
    }
  );

  test.each<{ error: GitError; message: string; publicMessage?: string }>([
    {
      error: { code: 'unknown', message: 'Fetch failed: /srv/x', publicReason: 'git timed out' },
      message: 'Failed to sync owner/repo: Fetch failed: /srv/x',
      publicMessage: 'Failed to sync owner/repo: git timed out.',
    },
    {
      error: { code: 'branch_not_found', branch: 'main' },
      message: "Failed to sync owner/repo: branch 'main' was not found on the remote.",
    },
    {
      error: { code: 'not_a_repo', path: '/srv/x' },
      message: 'Failed to sync owner/repo: its checkout is not a Git repository.',
    },
  ])(
    'rejects with the private and public cause when its sync fails: $error.code',
    async ({ error, message, publicMessage = message }) => {
      mockSyncRepository.mockResolvedValue({ ok: false, error });
      const codebase = project();
      await placeCheckout(undefined, codebase);
      await expect(ready(codebase, { shouldSync: true })).rejects.toMatchObject({
        message,
        publicMessage,
      });
    }
  );

  test('gets the App credential helper in App mode only', async () => {
    const codebase = project();
    await placeCheckout(undefined, codebase);
    await ready(codebase);
    expect(setupAppRepository).not.toHaveBeenCalled();
    await ready(codebase, { auth: app });
    expect(setupAppRepository.mock.calls).toEqual([[codebase.default_cwd]]);
  });
});
