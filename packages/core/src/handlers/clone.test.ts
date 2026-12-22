// @archon-test-isolated
/**
 * Unit tests for clone.ts (cloneRepository, registerRepository)
 *
 * Strategy:
 * - mock.module() for DB modules and @archon/paths (safe — no standalone test files for these)
 * - spyOn() for @archon/git (execFileAsync) and fs/promises (access, rm)
 *   to avoid process-global mock.module pollution that would break git.test.ts
 * - Lazy logger pattern means @archon/paths mock must be set up before the module import
 */
import { describe, test, expect, mock, beforeEach, afterAll, afterEach, spyOn } from 'bun:test';
import { dirname, join, resolve } from 'path';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { captureStubLogOutput, removeTempTree } from '@archon/paths/test-utils';
import * as fsPromises from 'fs/promises';
import * as gitUtils from '@archon/git';
import * as registrationRemote from '../services/registration-remote';
import type { Codebase } from '../types';
import * as helperInstaller from '../github-auth/credential-helper-install';
import { createGitHubAppAuthProvider } from '../github-auth/auth';
import { AppNotInstalledError } from '../github-auth/errors';
import type * as CodebaseDb from '../db/codebases';
import type * as Commands from '../utils/commands';
import { moveProjectRemedy } from '../utils/codebase-path';
import {
  CheckoutCodebaseAmbiguousError,
  findCodebaseForCheckoutPath,
  type CodebaseCheckoutResolverDeps,
} from '../services/codebase-checkout-resolver';
import { createMockLogger } from '../test/mocks/logger';

const realFsAccess = fsPromises.access;
const realFsStat = fsPromises.stat;
const realCheckoutRemote = registrationRemote.assertCheckoutRemote;
const realExecFileAsync = gitUtils.execFileAsync;
const realAddSafeDirectory = gitUtils.addSafeDirectory;

// Capture the real functions before the re-export is replaced by the module mock.
const { findCommandFiles: discoverCommandFiles, isPathInside } = await import(
  '@archon/paths/archon-paths'
);

const appRequest = mock(async () => {
  throw Object.assign(new Error('Not Found'), { status: 404 });
});
mock.module('@octokit/rest', () => ({
  Octokit: class {
    request = appRequest;
  },
}));

// ── DB mocks ────────────────────────────────────────────────────────────────
const mockCreateCodebase = mock<typeof CodebaseDb.createCodebase>(() =>
  Promise.resolve({
    id: 'codebase-uuid-1',
    name: 'owner/repo',
    repository_url: 'https://github.com/owner/repo',
    default_cwd: '/home/test/.archon/workspaces/owner/repo/source',
    storage_key: null,
    default_branch: null,
    ai_assistant_type: 'claude',
    kind: 'repo',
    commands: {},
    created_at: new Date(),
    updated_at: new Date(),
  })
);
const mockGetCodebaseCommands = mock<typeof CodebaseDb.getCodebaseCommands>(() =>
  Promise.resolve({})
);
const mockUpdateCodebaseCommands = mock<typeof CodebaseDb.updateCodebaseCommands>(() =>
  Promise.resolve()
);
const mockFindCodebaseByRepoUrl = mock<typeof CodebaseDb.findCodebaseByRepoUrl>(() =>
  Promise.resolve(null)
);
const mockFindCodebaseByDefaultCwd = mock<typeof CodebaseDb.findCodebaseByDefaultCwd>(() =>
  Promise.resolve(null)
);
const mockListCodebaseClaims = mock<typeof CodebaseDb.listCodebaseClaims>(() =>
  Promise.resolve([])
);
const mockUpdateCodebase = mock<typeof CodebaseDb.updateCodebase>(() => Promise.resolve());
const mockRemoveUnregisteredCheckout = mock<typeof CodebaseDb.removeUnregisteredCheckout>(
  (path, remove) => remove(path)
);
const mockCreateProjectSourceSymlink = mock((): Promise<void> => Promise.resolve());
const mockEnsureProjectStructure = mock((): Promise<void> => Promise.resolve());

mock.module('../db/codebases', () => ({
  createCodebase: mockCreateCodebase,
  removeUnregisteredCheckout: mockRemoveUnregisteredCheckout,
  getCodebaseCommands: mockGetCodebaseCommands,
  updateCodebaseCommands: mockUpdateCodebaseCommands,
  findCodebaseByRepoUrl: mockFindCodebaseByRepoUrl,
  findCodebaseByDefaultCwd: mockFindCodebaseByDefaultCwd,
  listCodebaseClaims: mockListCodebaseClaims,
  updateCodebase: mockUpdateCodebase,
}));

// ── @archon/paths mock ──────────────────────────────────────────────────────
const mockLogger = createMockLogger();
let managedSourceOverride: string | undefined;

const realCanonicalPath = await import('@archon/paths/canonical-path');
mock.module('@archon/paths/canonical-path', () => ({
  ...realCanonicalPath,
  // Resolves, then reads `fsPromises.realpath` at call time so the symlink test's spy still
  // drives it; the fixture's paths are fake, so a path that does not resolve keeps its form.
  canonicalPath: mock(async (p: string) => {
    const absolute = resolve(p.replace(/^~/, '/home/test'));
    try {
      return await fsPromises.realpath(absolute);
    } catch {
      return absolute;
    }
  }),
}));
mock.module('@archon/paths', () => ({
  createLogger: mock(() => mockLogger),
  expandTilde: mock((p: string) => p.replace(/^~/, '/home/test')),
  getCommandFolderSearchPaths: mock(() => ['.archon/commands']),
  ensureProjectStructure: mockEnsureProjectStructure,
  getProjectSourcePath: mock(
    (owner: string, repo: string) =>
      managedSourceOverride ?? `/home/test/.archon/workspaces/${owner}/${repo}/source`
  ),
  createProjectSourceSymlink: mockCreateProjectSourceSymlink,
  ProjectSourceOccupiedError: class extends Error {},
  isInsideArchonWorkspaces: (p: string) => isPathInside('/home/test/.archon/workspaces', p),
  parseOwnerRepo: mock((name: string) => {
    const parts = name.split('/');
    return parts.length === 2 ? { owner: parts[0], repo: parts[1] } : null;
  }),
  slugifyFolderName: mock((name: string) =>
    name
      .toLowerCase()
      .replace(/[^a-z0-9._-]+/g, '-')
      .replace(/^-+|-+$/g, '')
  ),
  ensureFolderProjectStructure: mock(() => Promise.resolve()),
  getFolderProjectRoot: mock((slug: string) => `/home/test/.archon/workspaces/_folder/${slug}`),
}));

// ── config-loader mock ──────────────────────────────────────────────────────
const mockLoadConfig = mock(() => Promise.resolve({ assistant: 'claude' }));
mock.module('../config/config-loader', () => ({
  loadConfig: mockLoadConfig,
  loadRepoConfig: mock(() => Promise.resolve({})),
}));

// ── utils/commands mock ─────────────────────────────────────────────────────
const mockFindCommandFiles = mock<typeof Commands.findCommandFiles>(() => Promise.resolve([]));
mock.module('../utils/commands', () => ({
  findCommandFiles: mockFindCommandFiles,
}));

// ── Import module under test AFTER mocks are registered ────────────────────
import {
  cloneRepository,
  registerRepository,
  registerFolder,
  inspectProjectBaseBranch,
} from './sql-registration';

// ── Spies for fs/promises and @archon/git ──────────────────────────────────
let spyCheckoutRemote: ReturnType<typeof spyOn>;
let spyFsAccess: ReturnType<typeof spyOn>;
let spyFsRm: ReturnType<typeof spyOn>;
let spyFsStat: ReturnType<typeof spyOn>;
let spyFsRealpath: ReturnType<typeof spyOn>;
let spyExecFileAsync: ReturnType<typeof spyOn>;
let spyAddSafeDirectory: ReturnType<typeof spyOn>;
let spyTrustRegisteredPath: ReturnType<typeof spyOn>;
let spyCloneGitRepository: ReturnType<typeof spyOn>;
let spyGetCanonicalRepoPath: ReturnType<typeof spyOn>;

function setupSpies(): void {
  spyCheckoutRemote = spyOn(registrationRemote, 'assertCheckoutRemote').mockResolvedValue(
    undefined
  );
  // Default: .git does NOT exist (no pre-existing clone)
  spyFsAccess = spyOn(fsPromises, 'access').mockRejectedValue(
    Object.assign(new Error('ENOENT'), { code: 'ENOENT' })
  );
  spyFsRm = spyOn(fsPromises, 'rm').mockResolvedValue(undefined);
  // Default: stat reports a directory (registerFolder happy path)
  spyFsStat = spyOn(fsPromises, 'stat').mockResolvedValue({
    isDirectory: () => true,
  } as Awaited<ReturnType<typeof fsPromises.stat>>);
  // Default: realpath is identity (no symlink to resolve) — the symlink
  // canonicalization test overrides this to return a distinct real path.
  spyFsRealpath = spyOn(fsPromises, 'realpath').mockImplementation(((p: string) =>
    Promise.resolve(p)) as unknown as typeof fsPromises.realpath);
  spyExecFileAsync = spyOn(gitUtils, 'execFileAsync').mockResolvedValue({
    stdout: '',
    stderr: '',
  });
  spyAddSafeDirectory = spyOn(gitUtils, 'addSafeDirectory').mockResolvedValue(false);
  spyTrustRegisteredPath = spyOn(gitUtils, 'trustRegisteredPath').mockResolvedValue(undefined);
  spyCloneGitRepository = spyOn(gitUtils, 'cloneRepository').mockResolvedValue({
    ok: true,
    value: undefined,
  });
  spyGetCanonicalRepoPath = spyOn(gitUtils, 'getCanonicalRepoPath').mockImplementation(
    (path: string): ReturnType<typeof gitUtils.getCanonicalRepoPath> =>
      Promise.resolve(gitUtils.toRepoPath(path))
  );
}

function restoreSpies(): void {
  spyCheckoutRemote?.mockRestore();
  spyFsAccess?.mockRestore();
  spyFsRm?.mockRestore();
  spyFsRealpath?.mockRestore();
  spyFsStat?.mockRestore();
  spyExecFileAsync?.mockRestore();
  spyAddSafeDirectory?.mockRestore();
  spyTrustRegisteredPath?.mockRestore();
  spyCloneGitRepository?.mockRestore();
  spyGetCanonicalRepoPath?.mockRestore();
}

function clearMocks(): void {
  // mockReset() clears both call history AND any queued mockResolvedValueOnce values,
  // preventing cross-test bleed when tests queue different return values.
  mockListCodebaseClaims.mockReset().mockResolvedValue([]);
  mockCreateCodebase.mockReset();
  mockGetCodebaseCommands.mockReset();
  mockUpdateCodebaseCommands.mockReset();
  mockFindCodebaseByRepoUrl.mockReset();
  mockFindCodebaseByDefaultCwd.mockReset();
  mockUpdateCodebase.mockReset();
  mockCreateProjectSourceSymlink.mockClear();
  mockRemoveUnregisteredCheckout.mockClear();
  mockEnsureProjectStructure.mockClear();
  mockFindCommandFiles.mockReset();
  mockLogger.info.mockClear();
  mockLogger.debug.mockClear();
  mockLogger.warn.mockClear();
  mockLogger.error.mockClear();

  // Restore sensible defaults after reset (mockReset removes all implementations)
  mockGetCodebaseCommands.mockResolvedValue({});
  mockUpdateCodebaseCommands.mockResolvedValue(undefined);
  mockFindCodebaseByRepoUrl.mockResolvedValue(null);
  mockFindCodebaseByDefaultCwd.mockResolvedValue(null);
  mockUpdateCodebase.mockResolvedValue(undefined);
  mockFindCommandFiles.mockResolvedValue([]);
}

afterAll(() => {
  restoreSpies();
});

// ── Helpers ─────────────────────────────────────────────────────────────────

/** Build a minimal codebase row for the mock to return */
function makeCodebase(overrides: Partial<Codebase> = {}): Codebase {
  return {
    id: 'codebase-uuid-1',
    name: 'owner/repo',
    repository_url: 'https://github.com/owner/repo',
    default_cwd: '/home/test/.archon/workspaces/owner/repo/source',
    storage_key: null,
    default_branch: null,
    ai_assistant_type: 'claude',
    kind: 'repo',
    commands: {},
    created_at: new Date(),
    updated_at: new Date(),
    ...overrides,
  };
}

function makeResolverDeps(
  overrides: Partial<CodebaseCheckoutResolverDeps> = {}
): CodebaseCheckoutResolverDeps {
  return {
    findCodebaseByDefaultCwd: async () => null,
    listCodebaseClaims: async () => [],
    getCanonicalRepoPath: async path => path,
    getGitCheckoutIdentity: async path => ({
      gitDir: `${path}/.git`,
      commonGitDir: `${path}/.git`,
      linkedWorktree: false,
    }),
    ...overrides,
  };
}

function getGitCloneCall(): Parameters<typeof gitUtils.cloneRepository> | undefined {
  return spyCloneGitRepository.mock.calls.at(-1) as
    | Parameters<typeof gitUtils.cloneRepository>
    | undefined;
}

/** Each clone is written to a private sibling of its project's `source/`. */
function privateClone(source: string) {
  const escaped = join(dirname(source), '.source.cloning-').replace(/[\\^$.|?*+()[\]{}]/g, '\\$&');
  return expect.stringMatching(new RegExp(`^${escaped}[0-9a-f]+$`));
}

describe('findCodebaseForCheckoutPath', () => {
  const cwd = resolve('/workspace/external-linked');
  const commonGitDir = '/metadata/repository';

  function externalLinkedError(): gitUtils.CanonicalRepoPathUnavailableError {
    return new gitUtils.CanonicalRepoPathUnavailableError(cwd, commonGitDir);
  }

  test('folder identity is exact, not inherited through a linked git worktree', async () => {
    const folder = makeCodebase({ kind: 'folder', default_cwd: resolve('/repo') });
    const deps = {
      findCodebaseByDefaultCwd: async (cwd: string) => (cwd === folder.default_cwd ? folder : null),
      listCodebaseClaims: async () => [folder],
      getCanonicalRepoPath: async () => folder.default_cwd,
    };
    expect(await findCodebaseForCheckoutPath(folder.default_cwd, deps)).toBe(folder);
    expect(await findCodebaseForCheckoutPath(resolve('/external-worktree'), deps)).toBeNull();
  });

  test('canonicalizes a forward-slash checkout before exact lookup', async () => {
    const gitSpelling = 'C:/workspace/primary';
    const canonical = resolve('/canonical/primary');
    const registered = makeCodebase({ default_cwd: canonical });
    const realpathSpy = spyOn(fsPromises, 'realpath').mockResolvedValue(canonical);
    try {
      await expect(
        findCodebaseForCheckoutPath(
          gitSpelling,
          makeResolverDeps({
            findCodebaseByDefaultCwd: async path => (path === canonical ? registered : null),
            // Only the exact lookup under the canonical spelling may answer.
            getCanonicalRepoPath: async () => {
              throw new Error('not reached');
            },
          })
        )
      ).resolves.toBe(registered);
    } finally {
      realpathSpy.mockRestore();
    }
  });

  test('matches an external linked worktree to its uniquely registered Git repository', async () => {
    const registered = makeCodebase({ default_cwd: '/workspace/primary' }) as Codebase;
    const separateClone = makeCodebase({
      id: 'separate-clone',
      default_cwd: '/workspace/separate-clone',
    }) as Codebase;
    const deps = makeResolverDeps({
      getCanonicalRepoPath: async () => {
        throw externalLinkedError();
      },
      listCodebaseClaims: async () => [registered, separateClone],
      getGitCheckoutIdentity: async path => ({
        gitDir: path === cwd ? `${commonGitDir}/worktrees/linked` : `${path}/.git`,
        commonGitDir:
          path === separateClone.default_cwd ? '/metadata/separate-clone' : commonGitDir,
        linkedWorktree: path === cwd,
      }),
    });

    await expect(findCodebaseForCheckoutPath(cwd, deps)).resolves.toBe(registered);
  });

  test('looks up a linked worktree primary under its canonical spelling', async () => {
    // `git worktree list` prints `C:/...` on Windows; `default_cwd` is stored canonically.
    const gitSpelling = resolve('/git-spelling/primary');
    const canonical = resolve('/canonical/primary');
    const registered = makeCodebase({ default_cwd: canonical }) as Codebase;
    const realpathSpy = spyOn(fsPromises, 'realpath').mockImplementation(((p: string) =>
      Promise.resolve(p === gitSpelling ? canonical : p)) as unknown as never);
    try {
      const deps = makeResolverDeps({
        getCanonicalRepoPath: async () => gitSpelling,
        findCodebaseByDefaultCwd: async path => (path === canonical ? registered : null),
      });
      await expect(findCodebaseForCheckoutPath(cwd, deps)).resolves.toBe(registered);
    } finally {
      realpathSpy.mockRestore();
    }
  });

  test('does not conflate a separate clone with the registered repository', async () => {
    const registered = makeCodebase({ default_cwd: '/workspace/primary' }) as Codebase;
    const deps = makeResolverDeps({
      getCanonicalRepoPath: async () => {
        throw externalLinkedError();
      },
      listCodebaseClaims: async () => [registered],
      getGitCheckoutIdentity: async path => ({
        gitDir: path === cwd ? `${commonGitDir}/worktrees/linked` : '/other/clone/.git',
        commonGitDir: path === cwd ? commonGitDir : '/other/clone/.git',
        linkedWorktree: path === cwd,
      }),
    });

    await expect(findCodebaseForCheckoutPath(cwd, deps)).resolves.toBeNull();
  });

  describe('a linked worktree whose primary checkout has no row', () => {
    const primary = resolve('/workspace/primary');
    const sibling = makeCodebase({ default_cwd: resolve('/workspace/sibling') }) as Codebase;

    function siblingDeps(
      readIdentity: CodebaseCheckoutResolverDeps['getGitCheckoutIdentity']
    ): CodebaseCheckoutResolverDeps {
      return makeResolverDeps({
        getCanonicalRepoPath: async () => primary,
        listCodebaseClaims: async () => [sibling],
        getGitCheckoutIdentity: readIdentity,
      });
    }

    test('matches the row an older version stored at a sibling worktree', async () => {
      const deps = siblingDeps(async path => ({
        gitDir: `${commonGitDir}/worktrees/${path}`,
        commonGitDir,
        linkedWorktree: true,
      }));
      await expect(findCodebaseForCheckoutPath(cwd, deps)).resolves.toBe(sibling);
    });

    test('does not match a sibling row whose worktree is gone', async () => {
      const deps = siblingDeps(async path => {
        if (path === sibling.default_cwd) throw new Error('not a git repository');
        return { gitDir: `${commonGitDir}/worktrees/linked`, commonGitDir, linkedWorktree: true };
      });
      await expect(findCodebaseForCheckoutPath(cwd, deps)).resolves.toBeNull();
    });
  });

  test('a checkout that is not a linked worktree never reads Git identity', async () => {
    const readIdentity = mock(async (): Promise<gitUtils.GitCheckoutIdentity> => {
      throw new Error('not reached');
    });
    const deps = makeResolverDeps({
      listCodebaseClaims: async () => [makeCodebase({ default_cwd: resolve('/elsewhere') })],
      getGitCheckoutIdentity: readIdentity,
    });
    await expect(findCodebaseForCheckoutPath(cwd, deps)).resolves.toBeNull();
    expect(readIdentity).not.toHaveBeenCalled();
  });

  test('rejects ambiguous registrations sharing one external Git directory', async () => {
    const first = makeCodebase({ id: 'first', default_cwd: '/workspace/first' }) as Codebase;
    const second = makeCodebase({ id: 'second', default_cwd: '/workspace/second' }) as Codebase;
    const deps = makeResolverDeps({
      getCanonicalRepoPath: async () => {
        throw externalLinkedError();
      },
      listCodebaseClaims: async () => [first, second],
      getGitCheckoutIdentity: async path => ({
        gitDir: path === cwd ? `${commonGitDir}/worktrees/linked` : commonGitDir,
        commonGitDir,
        linkedWorktree: path === cwd,
      }),
    });

    // Typed, so a bulk reader can isolate the one checkout without matching the message.
    await expect(findCodebaseForCheckoutPath(cwd, deps)).rejects.toBeInstanceOf(
      CheckoutCodebaseAmbiguousError
    );
  });
});

// ────────────────────────────────────────────────────────────────────────────
describe('cloneRepository', () => {
  beforeEach(() => {
    clearMocks();
    restoreSpies();
    setupSpies();
    delete process.env.GITHUB_TOKEN;
    delete process.env.GH_TOKEN;
    delete process.env.GITLAB_TOKEN;
    delete process.env.GITEA_TOKEN;
    delete process.env.GITHUB_URL;
  });

  describe('GitHub App registration', () => {
    const getInstallationToken = mock(
      async (_owner: string, _repo: string) => 'installation-secret'
    );
    const options = { githubAppAuth: { getInstallationToken } };
    let helper: ReturnType<typeof spyOn<typeof helperInstaller, 'installCredentialHelper'>>;

    beforeEach(() => {
      getInstallationToken.mockReset();
      getInstallationToken.mockResolvedValue('installation-secret');
      mockCreateCodebase.mockResolvedValue(makeCodebase());
      helper = spyOn(helperInstaller, 'installCredentialHelper').mockResolvedValue({
        kind: 'installed',
        helperPath: '/helper',
      });
    });
    afterEach(() => helper.mockRestore());

    test.each([
      'https://github.com/owner/repo.git',
      'github.com/owner/repo',
      'git@github.com:owner/repo.git',
    ])('clones %s with installation credentials and sets up before persistence', async url => {
      helper.mockImplementation(async () => {
        expect(mockCreateCodebase).not.toHaveBeenCalled();
        return { kind: 'installed', helperPath: '/helper' };
      });
      const result = await cloneRepository(url, options);
      expect(getInstallationToken).toHaveBeenCalledWith('owner', 'repo');
      expect(spyCloneGitRepository).toHaveBeenCalledWith(
        result.repositoryUrl,
        privateClone(result.defaultCwd),
        { credentials: { username: 'x-access-token', password: 'installation-secret' } }
      );
      expect(helper).toHaveBeenCalledWith(getGitCloneCall()?.[1]);
      process.env.GITHUB_TOKEN = 'pat';
      await cloneRepository('https://github.com/owner/repo');
      expect(spyCloneGitRepository.mock.calls.at(-1)?.[2]).toEqual({
        credentials: { username: 'x-access-token', password: 'pat' },
      });
      await cloneRepository('https://gitlab.com/owner/repo', options);
      expect(getInstallationToken).toHaveBeenCalledTimes(1);
      expect(helper).toHaveBeenCalledTimes(1);
    });

    test('rejects HTTP GitHub URLs before token lookup for clone and inspection', async () => {
      const url = 'http://github.com/owner/repo';
      await expect(cloneRepository(url, options)).rejects.toThrow('HTTPS');
      await expect(inspectProjectBaseBranch({ url }, options)).rejects.toThrow('HTTPS');
      expect(getInstallationToken).not.toHaveBeenCalled();
      expect(spyCloneGitRepository).not.toHaveBeenCalled();
      expect(mockEnsureProjectStructure).not.toHaveBeenCalled();
    });

    test('does not name a project after the login of an unreadable clone URL', async () => {
      const error = await cloneRepository('ssh://git:synthetic-secret@bad=host/repo').catch(
        (reason: unknown) => reason
      );
      expect(String(error)).toContain('cannot derive an owner and repository directory');
      expect(String(error)).not.toContain('synthetic-secret');
      expect(mockCreateCodebase).not.toHaveBeenCalled();
    });

    test('does not log a password embedded in an SSH clone URL', async () => {
      await cloneRepository('ssh://git:synthetic-secret@git.example.com/owner/repo');
      const logged = [mockLogger.info, mockLogger.debug, mockLogger.warn, mockLogger.error];
      expect(mockLogger.info).toHaveBeenCalled();
      expect(
        Bun.inspect(
          logged.map(log => log.mock.calls),
          { depth: 10 }
        )
      ).not.toContain('synthetic-secret');
    });

    test('restricts App credentials and helper setup to the exact GitHub host', async () => {
      await cloneRepository('https://github.com/owner/repo', options);
      await cloneRepository('https://github.com.attacker.test/owner/repo', options);
      expect(getInstallationToken).toHaveBeenCalledTimes(1);
      expect(helper).toHaveBeenCalledTimes(1);
      expect(spyCloneGitRepository.mock.calls.at(-1)?.[2]).toBeUndefined();
    });

    test('uses installation credentials for the GITHUB_URL Enterprise host only over its scheme', async () => {
      process.env.GITHUB_URL = 'https://github.example.com';
      try {
        await cloneRepository('https://github.example.com/owner/repo', options);
        expect(getInstallationToken).toHaveBeenCalledWith('owner', 'repo');
        expect(spyCloneGitRepository.mock.calls.at(-1)?.[2]).toEqual({
          credentials: { username: 'x-access-token', password: 'installation-secret' },
        });
        await expect(
          cloneRepository('http://github.example.com/owner/repo', options)
        ).rejects.toThrow('HTTPS');
        await cloneRepository('https://github.com/owner/other', options);
        expect(getInstallationToken).toHaveBeenCalledTimes(1);
      } finally {
        delete process.env.GITHUB_URL;
      }
    });

    test('uses installation credentials for a ported GITHUB_URL only on that port', async () => {
      process.env.GITHUB_URL = 'https://github.example.com:8443';
      try {
        await cloneRepository('https://github.example.com:8443/owner/repo', options);
        await cloneRepository('https://github.example.com/owner/other', options);
        await cloneRepository('https://github.example.com:9000/owner/third', options);
        expect(getInstallationToken).toHaveBeenCalledTimes(1);
        expect(getInstallationToken).toHaveBeenCalledWith('owner', 'repo');
        expect(spyCloneGitRepository.mock.calls.at(-1)?.[2]).toBeUndefined();
      } finally {
        delete process.env.GITHUB_URL;
      }
    });

    test('fixed installation preserves missing-installation guidance for clone and inspection', async () => {
      appRequest.mockClear();
      const provider = createGitHubAppAuthProvider(
        {
          appId: '123',
          privateKey: 'synthetic-key',
          slug: 'archon',
          defaultInstallationId: 555,
          apiBaseUrl: 'https://api.github.com',
        },
        async () => []
      );
      const fixedOptions = { githubAppAuth: provider };
      const url = 'https://github.com/missing/repo';
      await expect(cloneRepository(url, fixedOptions)).rejects.toThrow('not installed');
      await expect(inspectProjectBaseBranch({ url }, fixedOptions)).rejects.toThrow(
        'not installed'
      );
      expect(spyCloneGitRepository).not.toHaveBeenCalled();
      expect(mockCreateCodebase).not.toHaveBeenCalled();
      expect(mockEnsureProjectStructure).not.toHaveBeenCalled();
    });

    test('surfaces an unavailable installation before cloning or persistence', async () => {
      getInstallationToken.mockRejectedValue(new AppNotInstalledError('owner', 'repo', 'archon'));
      await expect(cloneRepository('https://github.com/owner/repo', options)).rejects.toThrow(
        'not installed'
      );
      expect(spyCloneGitRepository).not.toHaveBeenCalled();
      expect(mockCreateCodebase).not.toHaveBeenCalled();
    });

    test('removes a fresh checkout when helper setup fails', async () => {
      helper.mockResolvedValue({ kind: 'failed', error: new Error('config denied') });
      await expect(cloneRepository('https://github.com/owner/repo', options)).rejects.toThrow(
        'credential helper'
      );
      expect(spyFsRm.mock.calls.map((call: unknown[]) => call[0])).toEqual([
        getGitCloneCall()?.[1],
      ]);
      expect(mockCreateCodebase).not.toHaveBeenCalled();
    });

    test('refreshes the helper on an existing registration and preserves it on setup failure', async () => {
      spyFsAccess.mockResolvedValue(undefined);
      const existing = makeCodebase({ default_cwd: '/existing/checkout' });
      mockListCodebaseClaims.mockResolvedValue([existing]);
      expect((await cloneRepository('github.com/owner/repo', options)).alreadyExisted).toBe(true);
      expect(helper).toHaveBeenCalledWith('/existing/checkout');
      helper.mockResolvedValue({ kind: 'failed', error: new Error('config denied') });
      await expect(cloneRepository('github.com/owner/repo', options)).rejects.toThrow(
        'credential helper'
      );
      expect(getInstallationToken).not.toHaveBeenCalled();
      expect(spyCloneGitRepository).not.toHaveBeenCalled();
      expect(spyFsRm).not.toHaveBeenCalled();
      expect(mockUpdateCodebase).not.toHaveBeenCalled();
      expect(mockCreateCodebase).not.toHaveBeenCalled();
    });

    test('uses App credentials for inspection and installs the helper before explicit branch validation', async () => {
      const syntax = spyOn(gitUtils, 'validateBranchName').mockResolvedValue(undefined);
      const remote = spyOn(gitUtils, 'getDefaultRemote').mockResolvedValue('origin');
      const inspection = spyOn(gitUtils, 'inspectRemoteDefaultBranch').mockResolvedValue({
        status: 'available',
        defaultBranch: gitUtils.toBranchName('dev'),
      });
      const branchCheck = spyOn(gitUtils, 'inspectRemoteBranch');
      try {
        await inspectProjectBaseBranch({ url: 'https://github.com/owner/repo.git' }, options);
        expect(inspection).toHaveBeenCalledWith({
          kind: 'url',
          url: 'https://github.com/owner/repo.git',
          credentials: { username: 'x-access-token', password: 'installation-secret' },
        });
        expect(mockEnsureProjectStructure).not.toHaveBeenCalled();
        expect(mockCreateCodebase).not.toHaveBeenCalled();
        expect(helper).not.toHaveBeenCalled();
        branchCheck.mockImplementation(async () => {
          expect(helper).toHaveBeenCalled();
          expect(mockCreateCodebase).not.toHaveBeenCalled();
          return { status: 'available', exists: true };
        });
        await cloneRepository('https://github.com/owner/repo', { ...options, baseBranch: 'dev' });
        expect(branchCheck).toHaveBeenCalledWith(expect.objectContaining({ kind: 'local' }), 'dev');
        getInstallationToken.mockRejectedValue(new AppNotInstalledError('owner', 'repo'));
        await expect(
          inspectProjectBaseBranch({ url: 'https://github.com/owner/repo' }, options)
        ).rejects.toThrow('not installed');
      } finally {
        syntax.mockRestore();
        remote.mockRestore();
        inspection.mockRestore();
        branchCheck.mockRestore();
      }
    });
  });

  test('GitHub remote inspection uses password credentials without changing the URL', async () => {
    process.env.GH_TOKEN = 'inspection-token';
    const inspection = spyOn(gitUtils, 'inspectRemoteDefaultBranch').mockResolvedValue({
      status: 'available',
      defaultBranch: gitUtils.toBranchName('main'),
    });
    try {
      await inspectProjectBaseBranch({ url: 'https://github.com/owner/repo.git' });
      expect(inspection).toHaveBeenCalledWith({
        kind: 'url',
        url: 'https://github.com/owner/repo.git',
        credentials: { username: 'x-access-token', password: 'inspection-token' },
      });
    } finally {
      inspection.mockRestore();
    }
  });

  test('a failed remote lookup after cloning removes the new clone', async () => {
    const syntax = spyOn(gitUtils, 'validateBranchName').mockResolvedValue(undefined);
    const remote = spyOn(gitUtils, 'getDefaultRemote').mockRejectedValue(
      new Error('git remote failed')
    );
    try {
      await expect(
        cloneRepository('https://github.com/owner/repo', { baseBranch: 'dev' })
      ).rejects.toThrow('git remote failed');
      const target = getGitCloneCall()?.[1];
      expect(target).toBeDefined();
      expect(spyFsRm.mock.calls.filter((call: unknown[]) => call[0] === target)).toHaveLength(1);
      expect(mockCreateCodebase).not.toHaveBeenCalled();
    } finally {
      syntax.mockRestore();
      remote.mockRestore();
    }
  });

  test('an unknown explicit branch removes only the new clone and leaves registration retryable', async () => {
    const syntax = spyOn(gitUtils, 'validateBranchName').mockResolvedValue(undefined);
    const remote = spyOn(gitUtils, 'getDefaultRemote').mockResolvedValue('origin');
    const inspection = spyOn(gitUtils, 'inspectRemoteBranch').mockResolvedValue({
      status: 'available',
      exists: false,
    });
    try {
      await expect(
        cloneRepository('https://github.com/owner/repo', { baseBranch: 'unknown' })
      ).rejects.toThrow("'unknown' not found");
      const target = getGitCloneCall()?.[1];
      expect(target).toBeDefined();
      expect(spyFsRm.mock.calls.filter((call: unknown[]) => call[0] === target)).toHaveLength(1);
      expect(mockCreateCodebase).not.toHaveBeenCalled();
    } finally {
      syntax.mockRestore();
      remote.mockRestore();
      inspection.mockRestore();
    }
  });

  // ── URL normalization / happy-path cloning ─────────────────────────────
  describe('HTTPS URL cloning', () => {
    test('refuses to reclone a missing non-managed checkout with a trailing slash', async () => {
      mockListCodebaseClaims.mockResolvedValueOnce([
        makeCodebase({ default_cwd: '/some/local/checkout/' }),
      ]);

      await expect(cloneRepository('https://github.com/owner/repo')).rejects.toThrow(
        'checkout is missing'
      );
      expect(mockEnsureProjectStructure).not.toHaveBeenCalled();
      expect(spyCloneGitRepository).not.toHaveBeenCalled();
    });

    test('refuses to reclone through a symlink alias of the managed source', async () => {
      const source = '/home/test/.archon/workspaces/owner/repo/source';
      const alias = '/some/local/alias';
      spyFsRealpath.mockImplementation(async (path: string) => (path === alias ? source : path));
      mockListCodebaseClaims.mockResolvedValueOnce([makeCodebase({ default_cwd: alias })]);

      await expect(cloneRepository('https://github.com/owner/repo')).rejects.toThrow(
        'checkout is missing'
      );
      expect(mockEnsureProjectStructure).not.toHaveBeenCalled();
      expect(spyCloneGitRepository).not.toHaveBeenCalled();
    });

    test.each(['', '/', '/../missing/../source'])(
      'reclones a missing managed checkout into the managed directory on disk for saved suffix %j',
      async suffix => {
        const root = await fsPromises.mkdtemp(join(tmpdir(), 'archon-clone-retry-'));
        const source = join(root, 'managed', 'source');
        const origin = join(root, 'origin');
        managedSourceOverride = source;
        try {
          await fsPromises.mkdir(source, { recursive: true });
          execFileSync('git', ['init', '--bare', '-q', origin]);
          const saved = source + suffix;
          const existing = makeCodebase({ default_cwd: saved });
          mockListCodebaseClaims.mockResolvedValue([existing]);
          mockUpdateCodebase.mockImplementation(async (_target, data) => {
            if (data.default_cwd !== undefined) existing.default_cwd = data.default_cwd;
          });
          spyFsAccess.mockImplementation(realFsAccess);
          spyFsStat.mockImplementation(realFsStat);
          spyCheckoutRemote.mockImplementation(realCheckoutRemote);
          spyExecFileAsync.mockImplementation(realExecFileAsync);
          spyCloneGitRepository.mockImplementation(async (_url: string, target: string) => {
            execFileSync('git', ['clone', '-q', origin, target], { stdio: 'pipe' });
            execFileSync('git', [
              '-C',
              target,
              'remote',
              'set-url',
              'origin',
              'https://github.com/owner/repo',
            ]);
            return { ok: true, value: undefined };
          });

          const result = await cloneRepository('https://github.com/owner/repo');

          expect(await fsPromises.readdir(source)).toContain('.git');
          expect(result).toMatchObject({
            codebaseId: existing.id,
            defaultCwd: source,
            alreadyExisted: true,
          });
          expect(mockCreateCodebase).not.toHaveBeenCalled();
          expect(existing.default_cwd).toBe(source);
          expect((await cloneRepository('https://github.com/owner/repo')).defaultCwd).toBe(source);
          expect(spyCloneGitRepository).toHaveBeenCalledTimes(1);

          if (suffix === '/../missing/../source') {
            existing.default_cwd = saved;
            expect((await cloneRepository('https://github.com/owner/repo')).defaultCwd).toBe(
              source
            );
            expect(existing.default_cwd).toBe(source);
            expect(spyCloneGitRepository).toHaveBeenCalledTimes(1);
          }
        } finally {
          managedSourceOverride = undefined;
          spyFsRm.mockRestore();
          await removeTempTree(root);
        }
      }
    );

    test.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
      'refuses retry when the managed source cannot be inspected',
      async () => {
        const root = await fsPromises.mkdtemp(join(tmpdir(), 'archon-clone-unreadable-'));
        const source = join(root, 'managed', 'source');
        managedSourceOverride = source;
        try {
          await fsPromises.mkdir(join(root, 'managed'), { recursive: true });
          await fsPromises.chmod(join(root, 'managed'), 0o000);
          const existing = makeCodebase({ default_cwd: `${source}/` });
          mockListCodebaseClaims.mockResolvedValue([existing]);
          spyFsAccess.mockImplementation(realFsAccess);
          spyFsStat.mockImplementation(realFsStat);

          await expect(cloneRepository('https://github.com/owner/repo')).rejects.toMatchObject({
            code: 'EACCES',
          });

          expect(spyCloneGitRepository).not.toHaveBeenCalled();
          expect(mockEnsureProjectStructure).not.toHaveBeenCalled();
          expect(mockUpdateCodebase).not.toHaveBeenCalled();
        } finally {
          managedSourceOverride = undefined;
          await fsPromises.chmod(join(root, 'managed'), 0o755);
          await removeTempTree(root);
        }
      }
    );

    test.each([false, true])(
      'repeated clone retains one trust grant after setup (rejected: %s)',
      async rejected => {
        const home = await fsPromises.mkdtemp(join(tmpdir(), 'archon-clone-safe-'));
        const env = {
          HOME: home,
          XDG_CONFIG_HOME: home,
          GIT_CONFIG_GLOBAL: join(home, '.gitconfig'),
          GIT_CONFIG_NOSYSTEM: '1',
          GIT_CONFIG_COUNT: '0',
        };
        const previousEnv = Object.fromEntries(
          Object.keys(env).map(key => [key, process.env[key]])
        );
        try {
          Object.assign(process.env, env);
          spyExecFileAsync.mockImplementation(realExecFileAsync);
          spyAddSafeDirectory.mockImplementation(realAddSafeDirectory);
          await fsPromises.writeFile(
            env.GIT_CONFIG_GLOBAL,
            '[safe]\n directory = /workspace/other\n'
          );
          mockCreateCodebase.mockResolvedValue(makeCodebase());

          // The filesystem mock models a removed clone, so each invocation sets up the same path.
          if (rejected) {
            const syntax = spyOn(gitUtils, 'validateBranchName').mockResolvedValue(undefined);
            const remote = spyOn(gitUtils, 'getDefaultRemote').mockRejectedValue(
              new Error('registration failed')
            );
            try {
              await expect(
                cloneRepository('https://github.com/owner/repo', { baseBranch: 'dev' })
              ).rejects.toThrow('registration failed');
              const target = getGitCloneCall()?.[1];
              expect(spyFsRm.mock.calls.some((call: unknown[]) => call[0] === target)).toBe(true);
            } finally {
              syntax.mockRestore();
              remote.mockRestore();
            }
          } else {
            await cloneRepository('https://github.com/owner/repo');
            await cloneRepository('https://github.com/owner/repo');
          }

          expect(spyCloneGitRepository).toHaveBeenCalledTimes(rejected ? 1 : 2);
          const { stdout } = await realExecFileAsync('git', [
            'config',
            '--global',
            '--get-all',
            'safe.directory',
          ]);
          // The private clone's own grant is gone.
          expect(stdout.trim().split('\n')).toEqual([
            '/workspace/other',
            '/home/test/.archon/workspaces/owner/repo/source',
          ]);
        } finally {
          for (const [key, value] of Object.entries(previousEnv)) {
            if (value === undefined) delete process.env[key];
            else process.env[key] = value;
          }
          spyFsRm.mockRestore();
          await removeTempTree(home);
        }
      }
    );

    test('trusts the destination before clone can execute checkout hooks', async () => {
      mockCreateCodebase.mockResolvedValue(makeCodebase());
      const cloneWithHook: typeof gitUtils.cloneRepository = async (_url, target) => {
        expect(spyAddSafeDirectory).toHaveBeenCalledWith(target);
        return { ok: true, value: undefined };
      };
      spyCloneGitRepository.mockImplementation(cloneWithHook);
      await cloneRepository('https://github.com/owner/repo');
    });

    test('adds safe.directory before registration and propagates config failures', async () => {
      spyAddSafeDirectory.mockRejectedValueOnce(new Error('config locked'));
      await expect(cloneRepository('https://github.com/owner/repo')).rejects.toThrow(
        'config locked'
      );
      expect(mockCreateCodebase).not.toHaveBeenCalled();
      expect(spyCloneGitRepository).not.toHaveBeenCalled();
      expect(spyFsRm).not.toHaveBeenCalled();
    });
  });

  // ── GitHub token authentication ────────────────────────────────────────
  describe('GitHub token authentication', () => {
    beforeEach(() => {
      process.env.GH_TOKEN = 'ghp_testtoken123';
    });

    afterAll(() => {
      delete process.env.GITHUB_TOKEN;
      delete process.env.GH_TOKEN;
    });

    test('prefers GH_TOKEN over GITHUB_TOKEN as request-scoped clone credentials', async () => {
      process.env.GITHUB_TOKEN = 'ghp_other_identity';
      mockCreateCodebase.mockResolvedValueOnce(makeCodebase() as ReturnType<typeof makeCodebase>);

      const logOutput = captureStubLogOutput(mockLogger);
      try {
        await cloneRepository('https://github.com/owner/private-repo');
      } finally {
        logOutput.restore();
      }

      const cloneCall = getGitCloneCall();
      expect(cloneCall?.[0]).toBe('https://github.com/owner/private-repo');
      expect(cloneCall?.[2]).toEqual({
        credentials: { username: 'x-access-token', password: 'ghp_testtoken123' },
      });
      expect(logOutput.output()).not.toBe('');
    });

    test('does NOT inject GH_TOKEN into non-github URLs when no forge token set', async () => {
      delete process.env.GITLAB_TOKEN;
      mockCreateCodebase.mockResolvedValueOnce(
        makeCodebase({
          name: 'owner/repo',
          repository_url: 'https://gitlab.com/owner/repo',
        }) as ReturnType<typeof makeCodebase>
      );

      await cloneRepository('https://gitlab.com/owner/repo');

      expect(JSON.stringify(getGitCloneCall())).not.toContain('ghp_testtoken123');
    });
  });

  // ── resolveForgeAuth unit tests ──────────────────────────────────────────
  describe('resolveForgeAuth', () => {
    const { resolveForgeAuth } = require('./clone');

    test('returns GITLAB_TOKEN as oauth2 password credentials for gitlab.com', () => {
      process.env.GITLAB_TOKEN = 'glpat-xyz';
      const result = resolveForgeAuth('https://gitlab.com/owner/repo');
      expect(result).toEqual({ username: 'oauth2', password: 'glpat-xyz' });
      delete process.env.GITLAB_TOKEN;
    });

    test('returns undefined for unknown forge', () => {
      const result = resolveForgeAuth('https://bitbucket.org/owner/repo');
      expect(result).toBeUndefined();
    });

    test('resolves GH_TOKEN for a bare host/path once validateCloneUrl normalizes it', () => {
      process.env.GH_TOKEN = 'ghp_bare';
      const validated = gitUtils.validateCloneUrl('github.com/owner/repo');
      if (!validated.ok) throw new Error(validated.error);
      const result = resolveForgeAuth(validated.url);
      expect(result).toEqual({ username: 'x-access-token', password: 'ghp_bare' });
      delete process.env.GH_TOKEN;
    });

    test.each([
      ['GH_TOKEN', 'http://github.com/owner/repo'],
      ['GH_TOKEN', 'ssh://git@github.com/owner/repo'],
      ['GITLAB_TOKEN', 'http://gitlab.com/owner/repo'],
    ])('does not send %s to a known forge over a non-HTTPS URL: %s', (envVar, url) => {
      process.env[envVar] = 'tok-shouldnotleak';
      mockLogger.warn.mockClear();
      const result = resolveForgeAuth(url);
      delete process.env[envVar];
      expect(result).toBeUndefined();
      // The withheld token is visible in logs, without the token itself.
      expect(mockLogger.warn).toHaveBeenCalled();
      expect(JSON.stringify(mockLogger.warn.mock.calls)).not.toContain('tok-shouldnotleak');
    });

    test('sends a self-hosted token only over the configured scheme', () => {
      process.env.GITLAB_TOKEN = 'glpat-scheme';
      process.env.GITLAB_URL = 'https://code.mycompany.com';
      expect(resolveForgeAuth('http://code.mycompany.com/team/project')).toBeUndefined();

      // An explicitly configured http:// forge keeps working over http://.
      process.env.GITLAB_URL = 'http://code.mycompany.com';
      expect(resolveForgeAuth('http://code.mycompany.com/team/project')).toEqual({
        username: 'oauth2',
        password: 'glpat-scheme',
      });
      expect(resolveForgeAuth('https://code.mycompany.com/team/project')).toBeUndefined();

      delete process.env.GITLAB_URL;
      delete process.env.GITLAB_TOKEN;
    });

    test('sends the GitHub token to the GITHUB_URL Enterprise host only over its scheme and authority', () => {
      process.env.GH_TOKEN = 'ghp_enterprise';
      expect(resolveForgeAuth('https://github.example.com/o/r')).toBeUndefined();

      process.env.GITHUB_URL = 'https://github.example.com';
      expect(resolveForgeAuth('https://github.example.com/o/r')).toEqual({
        username: 'x-access-token',
        password: 'ghp_enterprise',
      });
      expect(resolveForgeAuth('http://github.example.com/o/r')).toBeUndefined();
      expect(resolveForgeAuth('https://github.example.com.attacker.test/o/r')).toBeUndefined();

      delete process.env.GITHUB_URL;
      delete process.env.GH_TOKEN;
    });

    test("a malformed GITHUB_URL does not withhold other forges' credentials", () => {
      process.env.GITHUB_URL = 'https://github.example.com/api/v3';
      process.env.GITLAB_URL = 'https://gitlab.corp.example';
      process.env.GITLAB_TOKEN = 'glpat-corp';
      expect(resolveForgeAuth('https://gitlab.corp.example/o/r')).toEqual({
        username: 'oauth2',
        password: 'glpat-corp',
      });

      delete process.env.GITHUB_URL;
      delete process.env.GITLAB_URL;
      delete process.env.GITLAB_TOKEN;
    });

    test('does not match forge name in URL path (security)', () => {
      process.env.GITLAB_TOKEN = 'glpat-leaked';
      const result = resolveForgeAuth('https://evil.example.com/gitlab/mirror');
      expect(result).toBeUndefined();
      delete process.env.GITLAB_TOKEN;
    });

    test.each([
      ['GITLAB_TOKEN', 'https://gitlab.attacker.example/x.git'],
      ['GITEA_TOKEN', 'https://gitea.attacker.example/x.git'],
      ['GITEA_TOKEN', 'https://forgejo.attacker.example/x.git'],
    ])('does not send %s to an unconfigured host named like a forge: %s', (envVar, url) => {
      process.env[envVar] = 'tok-shouldnotleak';
      const result = resolveForgeAuth(url);
      delete process.env[envVar];
      expect(result).toBeUndefined();
    });

    test.each(['GITEA_URL', 'FORGEJO_URL'])(
      'returns GITEA_TOKEN only when the %s host matches the clone URL',
      urlVar => {
        process.env[urlVar] = 'https://git.example.com';
        process.env.GITEA_TOKEN = 'gitea_tok_123';
        const result = resolveForgeAuth('https://git.example.com/group/app.git');
        expect(result).toEqual({ username: 'gitea_tok_123', password: '' });
        expect(resolveForgeAuth('https://other.example.com/group/app.git')).toBeUndefined();
        delete process.env[urlVar];
        delete process.env.GITEA_TOKEN;
      }
    );

    test('matches configured forge authentication by explicit authority', () => {
      process.env.GITLAB_URL = 'https://code.mycompany.com:8443';
      process.env.GITLAB_TOKEN = 'glpat-port';

      expect(resolveForgeAuth('https://code.mycompany.com:8443/team/project')).toEqual({
        username: 'oauth2',
        password: 'glpat-port',
      });
      expect(resolveForgeAuth('https://code.mycompany.com:9443/team/project')).toBeUndefined();

      delete process.env.GITLAB_URL;
      delete process.env.GITLAB_TOKEN;
    });

    test('URL fallback does not activate when token env var is unset', () => {
      process.env.GITEA_URL = 'https://git.example.com';
      delete process.env.GITEA_TOKEN;
      const result = resolveForgeAuth('https://git.example.com/group/app');
      expect(result).toBeUndefined();
      delete process.env.GITEA_URL;
    });
  });

  // ── Already-cloned directory ───────────────────────────────────────────
  describe('pre-existing clone', () => {
    beforeEach(() => {
      // .git directory exists
      spyFsAccess.mockResolvedValue(undefined);
      // The fake checkout is absent on disk, so saved-checkout verification has nothing to inspect.
      spyFsStat.mockImplementation(realFsStat);
    });

    test('returns existing codebase when directory and DB record exist', async () => {
      const existingCodebase = makeCodebase({
        id: 'existing-id',
        name: 'owner/repo',
        repository_url: 'https://github.com/owner/repo',
        default_cwd: '/home/test/.archon/workspaces/owner/repo/source',
        storage_key: null,
      });
      mockListCodebaseClaims.mockResolvedValueOnce([existingCodebase]);

      const result = await cloneRepository('https://github.com/owner/repo');

      expect(result.alreadyExisted).toBe(true);
      expect(result.codebaseId).toBe('existing-id');
      expect(spyCloneGitRepository).not.toHaveBeenCalled();
    });

    test('finds an existing codebase stored with a .git suffix', async () => {
      mockListCodebaseClaims.mockResolvedValueOnce([
        makeCodebase({
          id: 'found-via-git-suffix',
          repository_url: 'https://github.com/owner/repo.git',
        }),
      ]);

      const result = await cloneRepository('https://github.com/owner/repo');

      expect(result.alreadyExisted).toBe(true);
      expect(result.codebaseId).toBe('found-via-git-suffix');
    });
  });

  // ── Local path delegation ──────────────────────────────────────────────
  describe('local path delegation', () => {
    test.each([
      ['/home/user/myrepo', '/home/user/myrepo'],
      ['~/myrepo', '/home/test/myrepo'],
      ['./my-local-repo', './my-local-repo'],
    ])('registers local path %s in place at %s', async (input, registered) => {
      spyExecFileAsync.mockImplementation((_file: string, args: string[]) =>
        Promise.resolve({ stdout: args.includes('rev-parse') ? '.git' : '', stderr: '' })
      );
      mockCreateCodebase.mockResolvedValueOnce(makeCodebase());

      await cloneRepository(input);

      expect(spyCloneGitRepository).not.toHaveBeenCalled();
      expect(mockCreateCodebase).toHaveBeenCalledWith(
        expect.objectContaining({ default_cwd: resolve(registered) })
      );
    });
  });

  // ── Error handling ─────────────────────────────────────────────────────
  describe('error handling', () => {
    /** The store ran `place`, then its write failed. */
    function failAfterPlacing(error: Error): void {
      mockCreateCodebase.mockImplementationOnce(async (_input, options) => {
        await options?.place?.();
        throw error;
      });
    }
    let placement: { mockRestore: () => void }[] = [];
    beforeEach(() => {
      placement = [
        spyOn(fsPromises, 'rmdir').mockResolvedValue(undefined),
        spyOn(fsPromises, 'rename').mockResolvedValue(undefined),
      ];
    });
    afterEach(() => {
      for (const spy of placement) spy.mockRestore();
    });

    test('reports both registration and cleanup failures with the detached checkout path', async () => {
      const registrationError = new Error('Project owner at /existing/checkout; use worktrees');
      const cleanupError = new Error('permission denied');
      failAfterPlacing(registrationError);
      mockRemoveUnregisteredCheckout.mockImplementationOnce((path, remove) =>
        remove(`${path}.removing`)
      );
      spyFsRm.mockRejectedValueOnce(cleanupError);

      const error = await cloneRepository('https://github.com/owner/repo').catch(
        (error: unknown) => error
      );
      expect(error).toBeInstanceOf(AggregateError);
      expect(error instanceof AggregateError && error.errors).toEqual([
        registrationError,
        cleanupError,
      ]);
      expect(error instanceof Error && error.cause).toBe(registrationError);
      expect(error instanceof Error && error.message).toContain(
        'Checkout cleanup failed at /home/test/.archon/workspaces/owner/repo/source.removing:'
      );
    });

    test('reports a cleanup failure after the delete without a leftover path', async () => {
      const registrationError = new Error('registration failed');
      const lockError = new Error('lock release failed');
      failAfterPlacing(registrationError);
      mockRemoveUnregisteredCheckout.mockImplementationOnce(async (path, remove) => {
        await remove(`${path}.removing`);
        throw lockError;
      });

      const error = await cloneRepository('https://github.com/owner/repo').catch(
        (error: unknown) => error
      );
      expect(error instanceof AggregateError && error.errors).toEqual([
        registrationError,
        lockError,
      ]);
      expect(error instanceof Error && error.message).not.toContain('.removing');
    });

    test("a failed clone registers nothing and touches no project's checkout", async () => {
      spyCloneGitRepository.mockResolvedValue({
        ok: false,
        error: { code: 'unknown', message: 'fatal: repository unavailable' },
      });

      await expect(cloneRepository('https://github.com/owner/repo')).rejects.toThrow(
        'Failed to clone repository: fatal: repository unavailable'
      );
      expect(spyFsRm.mock.calls.map((call: unknown[]) => call[0])).toEqual([
        getGitCloneCall()?.[1],
      ]);
      expect(mockRemoveUnregisteredCheckout).not.toHaveBeenCalled();
      expect(mockCreateCodebase).not.toHaveBeenCalled();
    });

    test("a failed second lookup surfaces the clone's own error", async () => {
      spyCloneGitRepository.mockImplementation(async () => {
        mockListCodebaseClaims.mockRejectedValue(new Error('lookup unavailable'));
        return { ok: false, error: { code: 'unknown', message: 'fatal: unavailable' } };
      });
      await expect(cloneRepository('https://github.com/owner/repo')).rejects.toThrow(
        'Failed to clone repository: fatal: unavailable'
      );
    });
  });

  // ── Command auto-loading ───────────────────────────────────────────────
  describe('command auto-loading', () => {
    test('reports an unreadable command directory and keeps the saved checkout', async () => {
      const existing = makeCodebase();
      mockListCodebaseClaims.mockResolvedValueOnce([existing]);
      const error = Object.assign(new Error('commands unavailable'), { code: 'EACCES' });
      spyFsStat.mockImplementation(realFsStat);
      spyFsAccess.mockImplementation(async (path: Parameters<typeof fsPromises.access>[0]) => {
        if (!String(path).endsWith('.git')) throw error;
      });
      const result = await cloneRepository('https://github.com/owner/repo');
      expect(result).toMatchObject({ codebaseId: existing.id, commandCount: 0 });
      expect(mockLogger.warn).toHaveBeenCalled();
      expect(spyFsRm).not.toHaveBeenCalled();
    });

    test('preserves a registered checkout when loading its commands fails', async () => {
      spyFsAccess.mockImplementation(async (path: Parameters<typeof fsPromises.access>[0]) => {
        if (String(path).endsWith('.git')) throw new Error('missing checkout');
      });
      mockCreateCodebase.mockResolvedValueOnce(makeCodebase());
      mockFindCommandFiles.mockResolvedValue([{ commandName: 'build', relativePath: 'build.md' }]);
      const error = new Error('command store unavailable');
      mockGetCodebaseCommands.mockRejectedValueOnce(error);

      await expect(cloneRepository('https://github.com/owner/repo')).rejects.toBe(error);
      expect(mockCreateCodebase).toHaveBeenCalledTimes(1);
      expect(spyFsRm).not.toHaveBeenCalled();
    });
  });
});

// ────────────────────────────────────────────────────────────────────────────
describe('registerRepository', () => {
  beforeEach(() => {
    clearMocks();
    restoreSpies();
    setupSpies();
  });

  test.each([false, true])(
    'registers only executable command files (existing codebase: %s)',
    async alreadyExists => {
      const cwd = await fsPromises.mkdtemp(join(tmpdir(), 'archon-command-registration-'));
      try {
        const commandRoot = join(cwd, '.archon', 'commands');
        for (const folder of ['zeta', 'alpha', 'group/sub']) {
          await fsPromises.mkdir(join(commandRoot, folder), { recursive: true });
        }
        await fsPromises.writeFile(join(commandRoot, 'zeta', 'review.md'), 'zeta');
        await fsPromises.writeFile(join(commandRoot, 'alpha', 'review.md'), 'alpha');
        await fsPromises.writeFile(join(commandRoot, 'group', 'sub', 'hidden.md'), 'hidden');
        await fsPromises.writeFile(join(commandRoot, 'build.md'), 'build');
        const codebase = makeCodebase({ default_cwd: cwd });
        mockListCodebaseClaims.mockResolvedValue(alreadyExists ? [codebase] : []);
        mockCreateCodebase.mockResolvedValue(codebase);
        mockFindCommandFiles.mockImplementation(discoverCommandFiles);
        // Reusing a registered remote reloads its commands without creating another checkout.
        spyFsAccess.mockImplementation(async (path: Parameters<typeof fsPromises.access>[0]) => {
          if (!alreadyExists && String(path).endsWith('.git'))
            throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
        });

        const result = alreadyExists
          ? await cloneRepository('https://github.com/owner/repo')
          : await registerRepository(cwd);

        expect(mockUpdateCodebaseCommands).toHaveBeenCalledWith(codebase.id, {
          review: {
            path: join('.archon', 'commands', 'alpha', 'review.md'),
            description: 'From .archon/commands',
          },
          build: {
            path: join('.archon', 'commands', 'build.md'),
            description: 'From .archon/commands',
          },
        });
        expect(result.commandCount).toBe(2);
        expect(result.alreadyExisted).toBe(alreadyExists);
      } finally {
        restoreSpies();
        await removeTempTree(cwd);
      }
    }
  );

  test('canonicalizes a forward-slash path before validation, lookup and persistence', async () => {
    const gitSpelling = 'C:/workspace/myrepo';
    const canonical = resolve('/canonical/myrepo');
    spyFsRealpath.mockResolvedValue(canonical);
    mockCreateCodebase.mockResolvedValue(makeCodebase({ default_cwd: canonical }));

    const result = await registerRepository(gitSpelling);

    expect(mockFindCodebaseByDefaultCwd).toHaveBeenCalledWith(canonical);
    expect(mockCreateProjectSourceSymlink).toHaveBeenCalledWith('_local', 'myrepo', canonical);
    // It creates the source directory the link replaces, which breaks parallel registrations.
    expect(mockEnsureProjectStructure).not.toHaveBeenCalled();
    expect(mockCreateCodebase).toHaveBeenCalledWith(
      expect.objectContaining({ default_cwd: canonical })
    );
    expect(result.defaultCwd).toBe(canonical);
  });

  // ── Happy path ─────────────────────────────────────────────────────────
  test('registers a valid local git repo not yet in DB', async () => {
    spyExecFileAsync.mockImplementation((_cmd: string, args: string[]) => {
      if (args.includes('--git-dir')) return Promise.resolve({ stdout: '.git', stderr: '' });
      if (args.includes('--abbrev-ref'))
        return Promise.resolve({ stdout: 'develop\n', stderr: '' });
      if (args.at(-1) === 'remote') return Promise.resolve({ stdout: 'origin', stderr: '' });
      if (args.includes('get-url'))
        return Promise.resolve({ stdout: 'https://github.com/owner/repo', stderr: '' });
      return Promise.resolve({ stdout: '', stderr: '' });
    });
    mockFindCodebaseByDefaultCwd.mockResolvedValueOnce(null);
    mockCreateCodebase.mockResolvedValueOnce(
      makeCodebase({
        name: 'owner/repo',
        default_cwd: '/home/user/myrepo',
        storage_key: null,
      }) as ReturnType<typeof makeCodebase>
    );

    const result = await registerRepository('/home/user/myrepo');

    expect(result.alreadyExisted).toBe(false);
    expect(result.name).toBe('owner/repo');
    expect(mockCreateCodebase).toHaveBeenCalledWith(
      expect.objectContaining({ default_branch: null })
    );
  });

  test('returns existing record immediately when path already registered', async () => {
    spyExecFileAsync.mockResolvedValue({ stdout: '.git', stderr: '' });
    const existingCodebase = makeCodebase({
      id: 'existing-codebase-id',
      default_cwd: '/home/user/myrepo',
    });
    mockFindCodebaseByDefaultCwd.mockResolvedValueOnce(existingCodebase);

    const result = await registerRepository('/home/user/myrepo');

    expect(result.alreadyExisted).toBe(true);
    expect(result.codebaseId).toBe('existing-codebase-id');
    expect(mockCreateCodebase).not.toHaveBeenCalled();
  });

  test('reuses the registered primary checkout for a linked worktree', async () => {
    spyExecFileAsync.mockResolvedValue({ stdout: '.git', stderr: '' });
    spyGetCanonicalRepoPath.mockResolvedValueOnce(
      gitUtils.toRepoPath('/home/user/primary-checkout')
    );
    const existingCodebase = makeCodebase({
      id: 'primary-codebase-id',
      default_cwd: '/home/user/primary-checkout',
    });
    mockFindCodebaseByDefaultCwd.mockImplementation(async path =>
      path === resolve('/home/user/primary-checkout') ? existingCodebase : null
    );

    const result = await registerRepository('/home/user/sibling-worktree');

    expect(result).toMatchObject({
      alreadyExisted: true,
      codebaseId: 'primary-codebase-id',
      defaultCwd: '/home/user/primary-checkout',
    });
    expect(mockCreateProjectSourceSymlink).not.toHaveBeenCalled();
    expect(mockCreateCodebase).not.toHaveBeenCalled();
    expect(mockUpdateCodebase).not.toHaveBeenCalled();
  });

  /** Git for a linked worktree: no registered row shares its common directory. */
  function mockLinkedWorktreeGit(): void {
    spyExecFileAsync.mockImplementation((_cmd: string, args: string[]) =>
      Promise.resolve({
        stdout: args.includes('--git-common-dir')
          ? '/metadata/repository/worktrees/linked\n/metadata/repository\n'
          : '.git',
        stderr: '',
      })
    );
  }

  test('records the primary checkout when first registered from a linked worktree', async () => {
    const primary = resolve('/home/user/primary-checkout');
    mockLinkedWorktreeGit();
    spyGetCanonicalRepoPath.mockResolvedValue(gitUtils.toRepoPath(primary));
    mockCreateCodebase.mockResolvedValueOnce(makeCodebase({ default_cwd: primary }));

    await registerRepository('/home/user/first-worktree');

    expect(mockCreateProjectSourceSymlink).toHaveBeenCalledWith(
      expect.any(String),
      expect.any(String),
      primary
    );
    expect(mockCreateCodebase).toHaveBeenCalledWith(
      expect.objectContaining({ default_cwd: primary })
    );
  });

  test('records a --separate-git-dir worktree itself, having no primary to point to', async () => {
    const worktree = resolve('/home/user/external-worktree');
    mockLinkedWorktreeGit();
    spyGetCanonicalRepoPath.mockRejectedValue(
      new gitUtils.CanonicalRepoPathUnavailableError(worktree, '/metadata/repository')
    );
    mockCreateCodebase.mockResolvedValueOnce(makeCodebase({ default_cwd: worktree }));

    await registerRepository(worktree);

    expect(mockCreateCodebase).toHaveBeenCalledWith(
      expect.objectContaining({ default_cwd: worktree })
    );
  });

  test('refuses a worktree whose primary checkout is a folder project', async () => {
    const primary = resolve('/home/user/primary-checkout');
    const folder = makeCodebase({
      name: 'notes',
      kind: 'folder',
      default_cwd: primary,
      storage_key: null,
    });
    spyExecFileAsync.mockResolvedValue({ stdout: '.git', stderr: '' });
    spyGetCanonicalRepoPath.mockResolvedValue(gitUtils.toRepoPath(primary));
    mockFindCodebaseByDefaultCwd.mockImplementation(async path =>
      path === primary ? folder : null
    );

    await expect(registerRepository('/home/user/first-worktree')).rejects.toThrow(
      `Project "notes" is registered as a folder project at ${primary}`
    );
    expect(mockCreateCodebase).not.toHaveBeenCalled();
  });

  // ── Validation ─────────────────────────────────────────────────────────
  test('throws when path is not a git repository', async () => {
    spyExecFileAsync.mockRejectedValueOnce(new Error('not a git repository'));

    await expect(registerRepository('/home/user/not-a-repo')).rejects.toThrow(
      'Path is not a git repository'
    );
  });

  // ── Remote URL handling ────────────────────────────────────────────────
  test('uses directory name as repo name when no remote URL exists', async () => {
    spyExecFileAsync.mockImplementation((_cmd: string, args: string[]) => {
      if (args.includes('rev-parse')) return Promise.resolve({ stdout: '.git', stderr: '' });
      if (args.at(-1) === 'remote') return Promise.resolve({ stdout: '', stderr: '' });
      if (args.includes('get-url')) return Promise.reject(new Error('No such remote: origin'));
      return Promise.resolve({ stdout: '', stderr: '' });
    });
    mockFindCodebaseByDefaultCwd.mockResolvedValueOnce(null);
    mockCreateCodebase.mockResolvedValueOnce(
      makeCodebase({
        name: 'myrepo',
        default_cwd: '/home/user/myrepo',
        storage_key: null,
      }) as ReturnType<typeof makeCodebase>
    );

    await registerRepository('/home/user/myrepo');

    // Fallback name is directory basename
    const createArg = mockCreateCodebase.mock.calls[0]?.[0] as { name: string };
    expect(createArg.name).toBe('myrepo');
  });

  test('refuses unexpected git remote-url errors', async () => {
    spyExecFileAsync.mockImplementation((_cmd: string, args: string[]) => {
      if (args.includes('rev-parse')) return Promise.resolve({ stdout: '.git', stderr: '' });
      if (args.at(-1) === 'remote') return Promise.resolve({ stdout: 'origin', stderr: '' });
      if (args.includes('get-url'))
        return Promise.reject(new Error('permission denied: remote access'));
      return Promise.resolve({ stdout: '', stderr: '' });
    });
    mockFindCodebaseByDefaultCwd.mockResolvedValueOnce(null);
    mockCreateCodebase.mockResolvedValueOnce(makeCodebase() as ReturnType<typeof makeCodebase>);

    await expect(registerRepository('/home/user/myrepo')).rejects.toThrow(
      'permission denied: remote access'
    );
    expect(mockCreateCodebase).not.toHaveBeenCalled();
  });
});

// ────────────────────────────────────────────────────────────────────────────
describe('registerFolder', () => {
  beforeEach(() => {
    clearMocks();
    restoreSpies();
    setupSpies();
  });

  // ── Happy path ─────────────────────────────────────────────────────────
  test('registers a non-git directory as a folder project (kind: folder)', async () => {
    // resolve() the input so the expectation is portable: on Windows,
    // resolve('/tmp/platform') is 'D:\tmp\platform' (drive-qualified), and
    // registerFolder stores that resolved form (realpath spy is identity here).
    const inputPath = '/tmp/platform';
    const resolvedPath = resolve(inputPath);
    mockFindCodebaseByDefaultCwd.mockResolvedValueOnce(null);
    mockCreateCodebase.mockResolvedValueOnce(
      makeCodebase({
        id: 'folder-uuid-1',
        name: 'platform',
        repository_url: null,
        default_cwd: resolvedPath,
        storage_key: null,
      }) as ReturnType<typeof makeCodebase>
    );

    const result = await registerFolder(inputPath);

    expect(result.alreadyExisted).toBe(false);
    expect(result.name).toBe('platform');
    expect(result.repositoryUrl).toBeNull();
    expect(result.defaultBranch).toBeNull();
    expect(result.defaultCwd).toBe(resolvedPath);
    // No git commands were ever run
    expect(spyExecFileAsync.mock.calls.length).toBe(0);
    // createCodebase received kind: 'folder' and no repository_url
    expect(mockCreateCodebase).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'platform', default_cwd: resolvedPath, kind: 'folder' })
    );
    const createArg = mockCreateCodebase.mock.calls[0]?.[0] as { repository_url?: unknown };
    expect(createArg.repository_url).toBeUndefined();
  });

  test('uses the explicit name override when provided', async () => {
    mockFindCodebaseByDefaultCwd.mockResolvedValueOnce(null);
    mockCreateCodebase.mockResolvedValueOnce(makeCodebase() as ReturnType<typeof makeCodebase>);

    await registerFolder('/home/user/ops-client', 'Acme Ops');

    const createArg = mockCreateCodebase.mock.calls[0]?.[0] as { name: string };
    expect(createArg.name).toBe('Acme Ops');
  });

  // ── Validation ─────────────────────────────────────────────────────────
  test('throws when the path does not exist', async () => {
    // Canonicalization is fail-safe (it returns the unresolved path), so `stat`
    // is the existence gate. Both reject here the way the real fs does for a
    // missing path, so the registration is refused rather than stored.
    const enoent = Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    spyFsRealpath.mockRejectedValueOnce(enoent);
    spyFsStat.mockRejectedValueOnce(enoent);

    await expect(registerFolder('/tmp/does-not-exist')).rejects.toThrow('Path does not exist');
    expect(mockCreateCodebase.mock.calls.length).toBe(0);
  });

  test('throws when the path is a file, not a directory', async () => {
    spyFsStat.mockResolvedValueOnce({
      isDirectory: () => false,
    } as Awaited<ReturnType<typeof fsPromises.stat>>);

    await expect(registerFolder('/tmp/a-file.txt')).rejects.toThrow('Path is not a directory');
    expect(mockCreateCodebase.mock.calls.length).toBe(0);
  });

  test('refuses an existing repo registration without changing identity or storage', async () => {
    mockFindCodebaseByDefaultCwd.mockResolvedValueOnce(
      makeCodebase({ kind: 'repo', default_cwd: resolve('/tmp/platform') })
    );
    await expect(registerFolder('/tmp/platform')).rejects.toThrow('already registered as a repo');
    expect(mockCreateCodebase).not.toHaveBeenCalled();
    expect(spyExecFileAsync).not.toHaveBeenCalled();
  });
});

// ────────────────────────────────────────────────────────────────────────────
describe('remote registration identity', () => {
  beforeEach(() => {
    clearMocks();
    restoreSpies();
    setupSpies();
    delete process.env.GITHUB_TOKEN;
    delete process.env.GH_TOKEN;
  });

  // A same-named managed row may belong to another host sharing the database; the
  // real-git cases live in register-repository-shared-db.integration.test.ts.
  test('refuses to repoint a managed codebase onto a separate local checkout', async () => {
    const existingCodebase = makeCodebase({
      id: 'existing-id',
      name: 'owner/repo',
      repository_url: 'https://github.com/owner/repo',
      default_cwd: '/home/test/.archon/workspaces/owner/repo/source',
      storage_key: null,
    });
    spyExecFileAsync.mockImplementation((_cmd: string, args: string[]) => {
      if (args.includes('--git-dir')) return Promise.resolve({ stdout: '.git', stderr: '' });
      if (args.at(-1) === 'remote') return Promise.resolve({ stdout: 'origin', stderr: '' });
      if (args.includes('get-url'))
        return Promise.resolve({ stdout: 'https://github.com/owner/repo', stderr: '' });
      return Promise.resolve({ stdout: '', stderr: '' });
    });
    mockListCodebaseClaims.mockResolvedValue([existingCodebase]);

    const error = await registerRepository('/home/user/repo').then(
      () => undefined,
      (err: unknown) => err as Error
    );

    expect(error?.message).toContain('/home/test/.archon/workspaces/owner/repo/source');
    expect(error?.message).toContain(moveProjectRemedy('owner/repo', resolve('/home/user/repo')));
    expect(mockUpdateCodebase).not.toHaveBeenCalled();
    expect(mockCreateCodebase).not.toHaveBeenCalled();
    // The refusal is decided before anything is written to disk.
    expect(mockEnsureProjectStructure).not.toHaveBeenCalled();
    expect(mockCreateProjectSourceSymlink).not.toHaveBeenCalled();
  });

  test('treats a path that only contains .archon/workspaces outside the real root as local', async () => {
    const existingCodebase = makeCodebase({
      id: 'existing-id',
      name: 'owner/repo',
      default_cwd: '/home/test/.archon/workspaces/owner/repo/source',
      storage_key: null,
    });
    spyExecFileAsync.mockImplementation((_cmd: string, args: string[]) => {
      if (args.includes('--git-dir')) return Promise.resolve({ stdout: '.git', stderr: '' });
      if (args.at(-1) === 'remote') return Promise.resolve({ stdout: 'origin', stderr: '' });
      if (args.includes('get-url'))
        return Promise.resolve({ stdout: 'https://github.com/owner/repo', stderr: '' });
      return Promise.resolve({ stdout: '', stderr: '' });
    });
    mockListCodebaseClaims.mockResolvedValue([existingCodebase]);
    const lookalike = '/mnt/backup/.archon/workspaces/owner/repo/source';

    const error = await registerRepository(lookalike).then(
      () => undefined,
      (err: unknown) => err as Error
    );

    expect(error?.message).toContain(moveProjectRemedy('owner/repo', resolve(lookalike)));
  });

  test('should not downgrade default_cwd from local to managed path', async () => {
    // Existing codebase registered via local path
    const existingCodebase = makeCodebase({
      id: 'existing-id',
      name: 'owner/repo',
      repository_url: 'https://github.com/owner/repo',
      default_cwd: '/home/user/repo',
      storage_key: null,
    });
    spyFsAccess.mockResolvedValue(undefined);
    // A matching remote reuses the registered checkout before cloning.
    mockListCodebaseClaims.mockResolvedValue([existingCodebase]);
    mockCreateCodebase.mockResolvedValueOnce(makeCodebase() as ReturnType<typeof makeCodebase>);

    const result = await cloneRepository('https://github.com/owner/repo');

    // default_cwd should stay as local path (managed path is NOT "better")
    expect(result.defaultCwd).toBe('/home/user/repo');
    // updateCodebase should NOT be called with default_cwd (no downgrade)
    if (mockUpdateCodebase.mock.calls.length > 0) {
      const updateArgs = mockUpdateCodebase.mock.calls[0];
      expect(updateArgs?.[1].default_cwd).toBeUndefined();
    }
  });

  test('a matching name without a matching remote creates a separate project', async () => {
    const existingCodebase = makeCodebase({ repository_url: null, default_cwd: '/home/user/repo' });
    mockListCodebaseClaims.mockResolvedValue([existingCodebase]);
    mockCreateCodebase.mockImplementation(async input =>
      makeCodebase({ ...input, repository_url: input.repository_url ?? null })
    );

    const result = await cloneRepository('https://github.com/owner/repo');

    expect(result.name).toBe('owner/repo-2');
    expect(result.defaultCwd).toBe('/home/test/.archon/workspaces/owner/repo-2/source');
    expect(getGitCloneCall()?.[1]).toEqual(privateClone(result.defaultCwd));
    expect(result.alreadyExisted).toBe(false);
    expect(mockUpdateCodebase).not.toHaveBeenCalled();
  });
});

// ────────────────────────────────────────────────────────────────────────────
describe('RegisterResult shape', () => {
  beforeEach(() => {
    clearMocks();
    restoreSpies();
    setupSpies();
    delete process.env.GITHUB_TOKEN;
    delete process.env.GH_TOKEN;
  });

  test('cloneRepository result contains all expected fields', async () => {
    mockCreateCodebase.mockResolvedValueOnce(
      makeCodebase({
        id: 'abc-123',
        name: 'owner/repo',
        repository_url: 'https://github.com/owner/repo',
        default_cwd: '/home/test/.archon/workspaces/owner/repo/source',
        storage_key: null,
      }) as ReturnType<typeof makeCodebase>
    );

    const result = await cloneRepository('https://github.com/owner/repo');

    expect(result).toMatchObject({
      codebaseId: 'abc-123',
      name: 'owner/repo',
      repositoryUrl: 'https://github.com/owner/repo',
      defaultCwd: '/home/test/.archon/workspaces/owner/repo/source',
      commandCount: 0,
      alreadyExisted: false,
    });
  });
});

// ────────────────────────────────────────────────────────────────────────────
// The project name is stored as codebases.name and the clone target is a path on
// disk, so a remote that named a project before must keep naming it the same way.
// Remote spellings themselves are read by parseGitRemote (packages/paths/src/git-remote.test.ts);
// these cases pin how its parts become a name and a directory.
describe('project names and clone targets from remotes', () => {
  beforeEach(() => {
    clearMocks();
    restoreSpies();
    setupSpies();
    delete process.env.GITHUB_TOKEN;
    delete process.env.GH_TOKEN;
  });

  const registeredName = async (remote: string): Promise<string> => {
    spyExecFileAsync.mockImplementation((_cmd: string, args: string[]) => {
      if (args.includes('rev-parse')) return Promise.resolve({ stdout: '.git', stderr: '' });
      if (args.at(-1) === 'remote') return Promise.resolve({ stdout: 'origin', stderr: '' });
      if (args.includes('get-url')) return Promise.resolve({ stdout: remote, stderr: '' });
      return Promise.resolve({ stdout: '', stderr: '' });
    });
    mockCreateCodebase.mockResolvedValueOnce(makeCodebase() as ReturnType<typeof makeCodebase>);
    await registerRepository('/home/user/checkout');
    return (mockCreateCodebase.mock.calls[0]?.[0] as { name: string }).name;
  };

  const cloned = async (
    url: string
  ): Promise<{ name: string; repositoryUrl: string; targetPath: string }> => {
    mockCreateCodebase.mockResolvedValueOnce(makeCodebase() as ReturnType<typeof makeCodebase>);
    await cloneRepository(url);
    const created = mockCreateCodebase.mock.calls[0]?.[0] as {
      name: string;
      repository_url: string;
      default_cwd: string;
    };
    // Git is handed the same URL that is stored as the project's repository.
    expect(getGitCloneCall()?.[0]).toBe(created.repository_url);
    return {
      name: created.name,
      repositoryUrl: created.repository_url,
      targetPath: created.default_cwd,
    };
  };

  test.each([
    ['https://github.com/acme/app.git', 'acme/app'],
    ['git@gh-work:acme/app.git', 'acme/app'],
    ['deploy@github.com:acme/app.git', 'acme/app'],
    ['https://gitlab.com/group/sub/app.git', 'sub/app'],
    ['ssh://git@git.example.com:2222/acme/app.git', 'acme/app'],
    ['git+ssh://git@github.com/acme/app.git', 'acme/app'],
    ['https://git.example.com/app.git', 'git.example.com/app'],
    // The name of a single-segment remote drops the port; its clone directory keeps it.
    ['https://git.example.com:8443/app.git', 'git.example.com/app'],
    ['git@git.example.com:acme/my app.git', 'acme/my app'],
    ['ssh://git@git.example.com:2222/team/app#staging.git', 'team/app#staging'],
  ])('a checkout with remote %s registers as %s', async (remote, name) => {
    expect(await registeredName(remote)).toBe(name);
  });

  test.each([
    ['https://github.com/acme/app', 'acme/app', 'https://github.com/acme/app'],
    ['https://github.com/acme/app.git', 'acme/app', 'https://github.com/acme/app.git'],
    ['https://github.com/acme/app/', 'acme/app', 'https://github.com/acme/app'],
    ['github.com/acme/app', 'acme/app', 'https://github.com/acme/app'],
    ['git@github.com:acme/app.git', 'acme/app', 'https://github.com/acme/app.git'],
    ['git@GitHub.com:acme/app.git', 'acme/app', 'https://github.com/acme/app.git'],
    ['git@gh-work:acme/app.git', 'acme/app', 'https://gh-work/acme/app.git'],
    // An scp remote as a user other than git is handed to git as written.
    ['deploy@github.com:acme/app.git', 'acme/app', 'deploy@github.com:acme/app.git'],
    ['https://gitlab.com/group/sub/app.git', 'sub/app', 'https://gitlab.com/group/sub/app.git'],
    [
      'ssh://git@git.example.com:2222/acme/app.git',
      'acme/app',
      'ssh://git@git.example.com:2222/acme/app.git',
    ],
  ])('cloning %s registers %s at %s', async (url, name, repositoryUrl) => {
    const [owner, repo] = name.split('/');
    expect(await cloned(url)).toEqual({
      name,
      repositoryUrl,
      targetPath: `/home/test/.archon/workspaces/${owner}/${repo}/source`,
    });
  });

  test.each([
    [
      'https://git.example.com:8443/app.git',
      'https://git.example.com:8443/app.git',
      'git.example.com:8443/app',
    ],
    ['https://git.example.com/app.git', 'https://git.example.com/app.git', 'git.example.com/app'],
    [
      'ssh://Git.Example.com:2222/app.git',
      'ssh://Git.Example.com:2222/app.git',
      'Git.Example.com:2222/app',
    ],
    [
      'ssh://git@git.example.com:2222/team/app#staging.git',
      'ssh://git@git.example.com:2222/team/app#staging.git',
      'team/app#staging',
    ],
    [
      'git@git.example.com:acme/my app.git',
      'https://git.example.com/acme/my%20app.git',
      'acme/my%20app',
    ],
  ])('cloning %s hands git %s and clones into %s', async (url, source, directory) => {
    expect((await cloned(url)).targetPath).toBe(
      `/home/test/.archon/workspaces/${directory}/source`
    );
    expect(getGitCloneCall()?.[0]).toBe(source);
  });

  test.each(['foo', 'deploy@github.com:acme/..'])(
    'refuses to clone %s, which names no directory inside the workspace',
    async url => {
      await expect(cloneRepository(url)).rejects.toThrow('Failed to clone repository');
      expect(getGitCloneCall()).toBeUndefined();
    }
  );
});
