// @archon-test-isolated
/**
 * Tests for the GitHub App auth module.
 *
 * Strictly mocked at the @octokit/rest boundary — no live api.github.com calls
 * in CI (PRD Q7). `mock.module` is process-global; the file directive requests
 * a fresh process.
 */
import { mock, spyOn, describe, test, expect, beforeEach, afterEach } from 'bun:test';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Every constructor arg, in construction order, so tests can assert client config.
const octokitInits: unknown[] = [];

// One mockRequest used by every Octokit instance. Tests use mockResolvedValueOnce
// to queue responses in call order. The 'GET /repos/.../installation' and
// 'POST /app/installations/.../access_tokens' endpoints share this queue, so
// queue responses in execution order.
const mockRequest = mock(async (..._args: unknown[]) => ({
  status: 200,
  data: {},
}));

class FakeOctokit {
  // The constructor records its init payload so tests can assert auth config.
  constructor(init: unknown) {
    octokitInits.push(init);
  }
  request = mockRequest;
}

mock.module('@octokit/rest', () => ({ Octokit: FakeOctokit }));

// The real @octokit/auth-app exports `createAppAuth`; we don't actually exercise
// it in the cache/lookup paths (those go through Octokit.request), but the
// factory still passes `authStrategy: createAppAuth` to Octokit, so the symbol
// has to exist.
const mockCreateAppAuth = mock(() => async () => ({ token: 'mock-jwt' }));
mock.module('@octokit/auth-app', () => ({
  createAppAuth: mockCreateAppAuth,
}));

import { redactCredentialValues } from '@archon/paths/credential-redaction';
import { createGitHubAppAuthProvider } from './auth';
import { loadAppPrivateKey } from './private-key';
import { AppNotInstalledError, AppPrivateKeyError, OutsideTokenReachError } from './errors';
import type { TokenReach, TokenReachResolver } from './types';

const REAL_PEM =
  '-----BEGIN RSA PRIVATE KEY-----\nMIIBOgIBAAJBAKj34GkxFhD90vcNLYLInFEX6Ppy1tPf9Cnzj4p4WGeKLs1Pt8Qu\n-----END RSA PRIVATE KEY-----';

function makeProvider(
  opts: { defaultInstallationId?: number; apiBaseUrl?: string; reach?: TokenReachResolver } = {}
) {
  return createGitHubAppAuthProvider(
    {
      appId: '12345',
      privateKey: REAL_PEM,
      slug: 'archon-test',
      defaultInstallationId: opts.defaultInstallationId,
      apiBaseUrl: opts.apiBaseUrl ?? 'https://api.github.com',
    },
    opts.reach ?? (async () => [])
  );
}

/** The body of every token request so far, in order. */
function tokenRequests(): unknown[] {
  return mockRequest.mock.calls
    .filter(([route]) => route === 'POST /app/installations/{installation_id}/access_tokens')
    .map(([, body]) => body);
}

function tokenResponse(token: string, expiresInSec: number) {
  return {
    status: 201,
    data: {
      token,
      expires_at: new Date(Date.now() + expiresInSec * 1000).toISOString(),
    },
  };
}

beforeEach(() => {
  mockRequest.mockReset();
  octokitInits.length = 0;
});

describe('loadAppPrivateKey', () => {
  let savedEnv: NodeJS.ProcessEnv;

  beforeEach(() => {
    savedEnv = { ...process.env };
    delete process.env.GITHUB_APP_PRIVATE_KEY;
    delete process.env.GITHUB_APP_PRIVATE_KEY_PATH;
  });

  afterEach(() => {
    process.env = savedEnv;
  });

  test('returns inline PEM when GITHUB_APP_PRIVATE_KEY is set', () => {
    process.env.GITHUB_APP_PRIVATE_KEY = REAL_PEM;
    expect(loadAppPrivateKey()).toBe(REAL_PEM);
  });

  test('normalizes literal \\n to real newlines for .env-quoted values', () => {
    // Simulate `KEY="-----BEGIN...\n...\n-----END..."` style .env values.
    process.env.GITHUB_APP_PRIVATE_KEY = REAL_PEM.replace(/\n/g, '\\n');
    const loaded = loadAppPrivateKey();
    expect(loaded).toBe(REAL_PEM);
    expect(loaded.includes('\n')).toBe(true);
  });

  test('reads from GITHUB_APP_PRIVATE_KEY_PATH file when inline not set', () => {
    const dir = mkdtempSync(join(tmpdir(), 'gh-auth-test-'));
    const path = join(dir, 'app.pem');
    writeFileSync(path, REAL_PEM);
    process.env.GITHUB_APP_PRIVATE_KEY_PATH = path;
    try {
      expect(loadAppPrivateKey()).toBe(REAL_PEM);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('throws AppPrivateKeyError when neither env is set', () => {
    expect(() => loadAppPrivateKey()).toThrow(AppPrivateKeyError);
  });

  test('throws AppPrivateKeyError when file is not PEM-shaped', () => {
    const dir = mkdtempSync(join(tmpdir(), 'gh-auth-test-'));
    const path = join(dir, 'app.pem');
    writeFileSync(path, 'this is not a pem');
    process.env.GITHUB_APP_PRIVATE_KEY_PATH = path;
    try {
      expect(() => loadAppPrivateKey()).toThrow(AppPrivateKeyError);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('normalizes CRLF in file-loaded PEMs (Windows-edited .pem)', () => {
    // T5: Windows-edited .pem arrives with \r\n line endings. JWT signing
    // libraries vary in tolerance; we normalise so downstream signing never
    // sees CRLF.
    const dir = mkdtempSync(join(tmpdir(), 'gh-auth-test-'));
    const path = join(dir, 'app.pem');
    const crlfPem = REAL_PEM.replace(/\n/g, '\r\n');
    writeFileSync(path, crlfPem);
    process.env.GITHUB_APP_PRIVATE_KEY_PATH = path;
    try {
      const loaded = loadAppPrivateKey();
      expect(loaded.includes('\r')).toBe(false);
      expect(loaded).toBe(REAL_PEM);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('normalizes literal \\r\\n in inline value', () => {
    // T5: Windows-edited .env quoted PEM survives as `\\r\\n`; we collapse it.
    process.env.GITHUB_APP_PRIVATE_KEY = REAL_PEM.replace(/\n/g, '\\r\\n');
    const loaded = loadAppPrivateKey();
    expect(loaded.includes('\r')).toBe(false);
    expect(loaded).toBe(REAL_PEM);
  });
});

describe('getInstallationToken', () => {
  test('returns cached token when fresh (>5min remaining)', async () => {
    const provider = makeProvider();
    mockRequest
      .mockResolvedValueOnce({ status: 200, data: { id: 99 } }) // install lookup
      .mockResolvedValueOnce(tokenResponse('ghs_fresh', 3600)); // token issue

    const first = await provider.getInstallationToken('o', 'r');
    expect(first).toBe('ghs_fresh');

    // Second call must hit cache for BOTH the lookup and the token.
    const second = await provider.getInstallationToken('o', 'r');
    expect(second).toBe('ghs_fresh');
    expect(mockRequest).toHaveBeenCalledTimes(2);
  });

  test('refreshes when within 5min of expiry', async () => {
    const provider = makeProvider();
    mockRequest
      .mockResolvedValueOnce({ status: 200, data: { id: 99 } })
      .mockResolvedValueOnce(tokenResponse('ghs_expiring', 60)) // expires in 1min
      .mockResolvedValueOnce(tokenResponse('ghs_fresh', 3600));

    await provider.getInstallationToken('o', 'r');
    const second = await provider.getInstallationToken('o', 'r');
    expect(second).toBe('ghs_fresh');
    // 1 install lookup + 2 token issues.
    expect(mockRequest).toHaveBeenCalledTimes(3);
  });

  test('repository tokens verify installation access even with a default installation', async () => {
    const provider = makeProvider({ defaultInstallationId: 555 });
    mockRequest
      .mockResolvedValueOnce({ status: 200, data: { id: 99 } })
      .mockResolvedValueOnce(tokenResponse('ghs_repository', 3600));
    expect(await provider.getInstallationToken('owner', 'repo')).toBe('ghs_repository');
    expect(mockRequest.mock.calls[0]).toEqual([
      'GET /repos/{owner}/{repo}/installation',
      { owner: 'owner', repo: 'repo' },
    ]);
    expect(mockRequest.mock.calls[1]?.[1]).toEqual({
      installation_id: 99,
      repositories: ['repo'],
    });
  });
});

test('a minted installation token is masked in every later redaction', async () => {
  // No `ghs_` prefix, so only registration at mint can mask it.
  const token = 'minted-installation-token-0815';
  const provider = makeProvider();
  mockRequest
    .mockResolvedValueOnce({ status: 200, data: { id: 99 } })
    .mockResolvedValueOnce(tokenResponse(token, 3600));
  expect(await provider.getInstallationToken('o', 'r')).toBe(token);
  expect(redactCredentialValues(`push with ${token}`)).toBe('push with [REDACTED]');
});

describe('token reach', () => {
  test('adds the listed repositories of the same installation, once each and sorted', async () => {
    const provider = makeProvider({
      reach: async () => [
        { kind: 'repository', owner: 'acme', repo: 'widgets' },
        { kind: 'repository', owner: 'acme', repo: 'Docs' },
        { kind: 'repository', owner: 'other', repo: 'elsewhere' },
        { kind: 'owner', owner: 'other' },
        { kind: 'repository', owner: 'acme', repo: 'factory' },
      ],
    });
    provider.primeInstallationLookup('acme', 'factory', 7);
    provider.primeInstallationLookup('acme', 'widgets', 7);
    provider.primeInstallationLookup('acme', 'docs', 7);
    provider.primeInstallationLookup('other', 'elsewhere', 8);
    mockRequest.mockResolvedValueOnce(tokenResponse('ghs_set', 3600));

    expect(await provider.getInstallationToken('acme', 'factory')).toBe('ghs_set');
    expect(tokenRequests()).toEqual([
      { installation_id: 7, repositories: ['Docs', 'factory', 'widgets'] },
    ]);
  });

  test("the project owner's owner/* mints a token for the whole installation", async () => {
    const provider = makeProvider({ reach: async () => [{ kind: 'owner', owner: 'ACME' }] });
    provider.primeInstallationLookup('acme', 'tools', 7);
    mockRequest.mockResolvedValueOnce(tokenResponse('ghs_all', 3600));

    expect(await provider.getInstallationToken('acme', 'tools')).toBe('ghs_all');
    expect(tokenRequests()).toEqual([{ installation_id: 7 }]);
  });

  test('a changed reach mints a new token instead of serving the cached one', async () => {
    let reach: Awaited<ReturnType<TokenReachResolver>> = [];
    const provider = makeProvider({ reach: async () => reach });
    provider.primeInstallationLookup('acme', 'factory', 7);
    mockRequest
      .mockResolvedValueOnce(tokenResponse('ghs_own', 3600))
      .mockResolvedValueOnce(tokenResponse('ghs_all', 3600));

    expect(await provider.getInstallationToken('acme', 'factory')).toBe('ghs_own');
    reach = [{ kind: 'owner', owner: 'acme' }];
    expect(await provider.getInstallationToken('acme', 'factory')).toBe('ghs_all');
  });

  test('a listed repository the App cannot reach fails the token', async () => {
    const provider = makeProvider({
      reach: async () => [{ kind: 'repository', owner: 'acme', repo: 'gone' }],
    });
    provider.primeInstallationLookup('acme', 'factory', 7);
    mockRequest.mockRejectedValueOnce(Object.assign(new Error('Not Found'), { status: 404 }));

    await expect(provider.getInstallationToken('acme', 'factory')).rejects.toBeInstanceOf(
      AppNotInstalledError
    );
    expect(tokenRequests()).toEqual([]);
  });
});

describe('getProjectToken', () => {
  const factory = { kind: 'repository' as const, owner: 'acme', repo: 'factory' };

  test('reach is matched whatever the case of the project, the listed and the requested names', async () => {
    const provider = makeProvider({
      reach: async () => [{ kind: 'repository', owner: 'Acme', repo: 'Widgets' }],
    });
    provider.primeInstallationLookup('acme', 'factory', 7);
    provider.primeInstallationLookup('acme', 'widgets', 7);
    mockRequest.mockResolvedValueOnce(tokenResponse('ghs_widgets', 3600));

    expect(
      await provider.getProjectToken(
        { kind: 'repository', owner: 'ACME', repo: 'Factory' },
        { owner: 'acme', repo: 'WIDGETS' }
      )
    ).toBe('ghs_widgets');
    expect(tokenRequests()).toEqual([{ installation_id: 7, repositories: ['Factory', 'Widgets'] }]);
  });

  test("a repository the project's reach does not cover is refused before any lookup or token", async () => {
    const provider = makeProvider({
      reach: async () => [{ kind: 'repository', owner: 'acme', repo: 'widgets' }],
    });
    await expect(
      provider.getProjectToken(factory, { owner: 'acme', repo: 'secrets' })
    ).rejects.toBeInstanceOf(OutsideTokenReachError);
    expect(mockRequest).not.toHaveBeenCalled();
  });

  test("a folder project's token covers its listed repositories in that installation, and nothing without an entry", async () => {
    let reach: TokenReach = [
      { kind: 'repository', owner: 'acme', repo: 'api' },
      { kind: 'repository', owner: 'acme', repo: 'web' },
    ];
    const keys: string[] = [];
    const provider = makeProvider({
      reach: async key => {
        keys.push(key);
        return reach;
      },
    });
    provider.primeInstallationLookup('acme', 'api', 7);
    provider.primeInstallationLookup('acme', 'web', 7);
    mockRequest.mockResolvedValueOnce(tokenResponse('ghs_folder', 3600));
    const folder = { kind: 'folder' as const, slug: 'services' };

    expect(await provider.getProjectToken(folder, { owner: 'acme', repo: 'api' })).toBe(
      'ghs_folder'
    );
    expect(keys).toEqual(['_folder/services']);
    expect(tokenRequests()).toEqual([{ installation_id: 7, repositories: ['api', 'web'] }]);

    reach = [];
    await expect(
      provider.getProjectToken(folder, { owner: 'acme', repo: 'api' })
    ).rejects.toBeInstanceOf(OutsideTokenReachError);
  });

  test("a listed repository in another installation gets that installation's token, limited to the reach there", async () => {
    const provider = makeProvider({
      reach: async () => [
        { kind: 'repository', owner: 'partner', repo: 'api' },
        { kind: 'repository', owner: 'partner', repo: 'sdk' },
        { kind: 'repository', owner: 'acme', repo: 'widgets' },
      ],
    });
    provider.primeInstallationLookup('acme', 'factory', 7);
    provider.primeInstallationLookup('acme', 'widgets', 7);
    provider.primeInstallationLookup('partner', 'api', 8);
    provider.primeInstallationLookup('partner', 'sdk', 8);
    mockRequest.mockResolvedValueOnce(tokenResponse('ghs_partner', 3600));

    expect(await provider.getProjectToken(factory, { owner: 'Partner', repo: 'API' })).toBe(
      'ghs_partner'
    );
    expect(tokenRequests()).toEqual([{ installation_id: 8, repositories: ['api', 'sdk'] }]);
  });

  test("another owner's owner/* reaches any of its repositories with its whole installation", async () => {
    const provider = makeProvider({ reach: async () => [{ kind: 'owner', owner: 'partner' }] });
    provider.primeInstallationLookup('partner', 'anything', 8);
    mockRequest.mockResolvedValueOnce(tokenResponse('ghs_partner_all', 3600));

    expect(await provider.getProjectToken(factory, { owner: 'partner', repo: 'anything' })).toBe(
      'ghs_partner_all'
    );
    expect(tokenRequests()).toEqual([{ installation_id: 8 }]);
  });
});

describe('resolveInstallationId', () => {
  test('caches owner/repo → installationId across calls', async () => {
    const provider = makeProvider();
    mockRequest.mockResolvedValueOnce({ status: 200, data: { id: 42 } });

    const id1 = await provider.resolveInstallationId('o', 'r');
    const id2 = await provider.resolveInstallationId('o', 'r');
    expect(id1).toBe(42);
    expect(id2).toBe(42);
    expect(mockRequest).toHaveBeenCalledTimes(1);
  });

  test('treats owner/repo case-insensitively for cache key', async () => {
    const provider = makeProvider();
    mockRequest.mockResolvedValueOnce({ status: 200, data: { id: 7 } });

    await provider.resolveInstallationId('Owner', 'Repo');
    const second = await provider.resolveInstallationId('owner', 'repo');
    expect(second).toBe(7);
    expect(mockRequest).toHaveBeenCalledTimes(1);
  });

  test('throws AppNotInstalledError on 404', async () => {
    const provider = makeProvider();
    const err = Object.assign(new Error('Not Found'), { status: 404 });
    mockRequest.mockRejectedValueOnce(err);

    await expect(provider.resolveInstallationId('missing', 'repo')).rejects.toBeInstanceOf(
      AppNotInstalledError
    );
  });

  test('retries a cold-cache lookup on 5xx and succeeds', async () => {
    const provider = makeProvider();
    mockRequest
      .mockRejectedValueOnce(Object.assign(new Error('Server Error'), { status: 500 }))
      .mockResolvedValueOnce({ status: 200, data: { id: 42 } });

    expect(await provider.resolveInstallationId('o', 'r')).toBe(42);
    expect(mockRequest).toHaveBeenCalledTimes(2);
  });

  test('throws after exhausting retries on a cold-cache 5xx', async () => {
    const provider = makeProvider();
    const err = Object.assign(new Error('Server Error'), { status: 502 });
    mockRequest.mockRejectedValue(err);

    await expect(provider.resolveInstallationId('o', 'r')).rejects.toBe(err);
    expect(mockRequest).toHaveBeenCalledTimes(3);
  });

  test('does not retry a 4xx other than 404', async () => {
    const provider = makeProvider();
    const err = Object.assign(new Error('Bad credentials'), { status: 401 });
    mockRequest.mockRejectedValueOnce(err);

    await expect(provider.resolveInstallationId('o', 'r')).rejects.toBe(err);
    expect(mockRequest).toHaveBeenCalledTimes(1);
  });
});

describe('expired lookup fallback', () => {
  const baseTime = 1_700_000_000_000;
  let mockedNow = baseTime;
  let nowSpy: ReturnType<typeof spyOn>;

  beforeEach(() => {
    mockedNow = baseTime;
    nowSpy = spyOn(Date, 'now').mockImplementation(() => mockedNow);
  });

  afterEach(() => {
    nowSpy.mockRestore();
  });

  async function primeThenExpire(): Promise<ReturnType<typeof makeProvider>> {
    const provider = makeProvider();
    mockRequest.mockResolvedValueOnce({ status: 200, data: { id: 555 } });
    await provider.resolveInstallationId('o', 'r');
    mockedNow = baseTime + 60 * 60 * 1000 + 1;
    return provider;
  }

  test('serves the expired id without retrying when the re-lookup fails with 5xx', async () => {
    const provider = await primeThenExpire();
    mockRequest.mockRejectedValueOnce(Object.assign(new Error('Server Error'), { status: 500 }));

    expect(await provider.resolveInstallationId('o', 'r')).toBe(555);
    expect(mockRequest).toHaveBeenCalledTimes(2);
  });

  test('keeps re-trying the lookup and adopts the new id once GitHub recovers', async () => {
    const provider = await primeThenExpire();
    mockRequest
      .mockRejectedValueOnce(Object.assign(new Error('Server Error'), { status: 500 }))
      .mockResolvedValueOnce({ status: 200, data: { id: 777 } });

    expect(await provider.resolveInstallationId('o', 'r')).toBe(555);
    expect(await provider.resolveInstallationId('o', 'r')).toBe(777);
    expect(await provider.resolveInstallationId('o', 'r')).toBe(777);
    expect(mockRequest).toHaveBeenCalledTimes(3);
  });

  test('still throws AppNotInstalledError on 404 instead of serving the expired id', async () => {
    const provider = await primeThenExpire();
    mockRequest.mockRejectedValueOnce(Object.assign(new Error('Not Found'), { status: 404 }));

    await expect(provider.resolveInstallationId('o', 'r')).rejects.toBeInstanceOf(
      AppNotInstalledError
    );
  });

  test('mints a token for the expired id when the lookup is down', async () => {
    const provider = await primeThenExpire();
    mockRequest
      .mockRejectedValueOnce(Object.assign(new Error('Server Error'), { status: 500 }))
      .mockResolvedValueOnce(tokenResponse('ghs_during_outage', 3600));

    expect(await provider.getInstallationToken('o', 'r')).toBe('ghs_during_outage');
    expect(mockRequest.mock.calls[2]?.[1]).toEqual({ installation_id: 555, repositories: ['r'] });
  });
});

describe('token issuance retry', () => {
  test('retries access_tokens on 5xx', async () => {
    const provider = makeProvider();
    provider.primeInstallationLookup('o', 'r', 9);
    mockRequest
      .mockRejectedValueOnce(Object.assign(new Error('Server Error'), { status: 503 }))
      .mockResolvedValueOnce(tokenResponse('ghs_retry', 3600));

    expect(await provider.getInstallationToken('o', 'r')).toBe('ghs_retry');
    expect(mockRequest).toHaveBeenCalledTimes(2);
  });
});

describe('primeInstallationLookup', () => {
  test('fixed-install mode uses the webhook installation for repository tokens', async () => {
    const provider = makeProvider({ defaultInstallationId: 555 });
    provider.primeInstallationLookup('Owner', 'Repo', 99);
    mockRequest.mockResolvedValueOnce(tokenResponse('ghs_webhook', 3600));

    expect(await provider.getInstallationToken('owner', 'repo')).toBe('ghs_webhook');
    expect(mockRequest.mock.calls).toEqual([
      [
        'POST /app/installations/{installation_id}/access_tokens',
        { installation_id: 99, repositories: ['repo'] },
      ],
    ]);
  });

  test('priming from webhook payload skips the lookup HTTP call', async () => {
    const provider = makeProvider();
    provider.primeInstallationLookup('o', 'r', 1234);

    mockRequest.mockResolvedValueOnce(tokenResponse('ghs_primed', 3600));
    const token = await provider.getInstallationToken('o', 'r');
    expect(token).toBe('ghs_primed');
    // Only the token issuance — no lookup.
    expect(mockRequest).toHaveBeenCalledTimes(1);
  });
});

describe('invalidateToken', () => {
  test('causes next call to re-issue', async () => {
    const provider = makeProvider();
    provider.primeInstallationLookup('o', 'r', 1);
    mockRequest
      .mockResolvedValueOnce(tokenResponse('ghs_first', 3600))
      .mockResolvedValueOnce({ status: 200, data: { id: 1 } })
      .mockResolvedValueOnce(tokenResponse('ghs_second', 3600));

    const first = await provider.getInstallationToken('o', 'r');
    expect(first).toBe('ghs_first');

    provider.invalidateToken(1);

    const second = await provider.getInstallationToken('o', 'r');
    expect(second).toBe('ghs_second');
    expect(mockRequest).toHaveBeenCalledTimes(3);
  });

  test('cascades lookupCache eviction so an App reinstall picks up the new id', async () => {
    // C2 regression: invalidateToken used to leave the lookupCache populated,
    // so an App uninstall+reinstall (which assigns a NEW installationId)
    // would keep resolving to the dead OLD id for up to 1h.
    const provider = makeProvider();
    // First sequence: install lookup → token issue (OLD id = 11)
    mockRequest
      .mockResolvedValueOnce({ status: 200, data: { id: 11 } })
      .mockResolvedValueOnce(tokenResponse('ghs_pre_reinstall', 3600));
    await provider.getInstallationToken('o', 'r');

    // App is uninstalled + reinstalled — the next install lookup should
    // return the NEW id. Without the cascade, the cached lookupCache would
    // short-circuit and we'd serve the dead OLD id forever.
    provider.invalidateToken(11);

    mockRequest
      .mockResolvedValueOnce({ status: 200, data: { id: 22 } }) // NEW id
      .mockResolvedValueOnce(tokenResponse('ghs_post_reinstall', 3600));
    const fresh = await provider.getInstallationToken('o', 'r');
    expect(fresh).toBe('ghs_post_reinstall');
    // 4 calls total: 2 lookups + 2 token issues (lookup re-ran post-eviction).
    expect(mockRequest).toHaveBeenCalledTimes(4);
  });
});

describe('invalidateRepo', () => {
  test('evicts repository and fixed-install caches', async () => {
    const provider = makeProvider({ defaultInstallationId: 555 });
    provider.primeInstallationLookup('fixed', 'one', 555);
    mockRequest
      .mockResolvedValueOnce(tokenResponse('ghs_fixed_before', 3600))
      .mockResolvedValueOnce({ status: 200, data: { id: 99 } })
      .mockResolvedValueOnce(tokenResponse('ghs_repo_before', 3600));
    expect(await provider.getInstallationToken('fixed', 'one')).toBe('ghs_fixed_before');
    expect(await provider.getInstallationToken('owner', 'repo')).toBe('ghs_repo_before');
    expect(tokenRequests().at(-1)).toEqual({ installation_id: 99, repositories: ['repo'] });
    const fixedClient = await provider.getOctokitForInstallation('owner', 'repo');

    provider.invalidateRepo('owner', 'repo');

    expect(await provider.getOctokitForInstallation('owner', 'repo')).not.toBe(fixedClient);
    mockRequest
      .mockResolvedValueOnce(tokenResponse('ghs_fixed_after', 3600))
      .mockResolvedValueOnce({ status: 200, data: { id: 100 } })
      .mockResolvedValueOnce(tokenResponse('ghs_repo_after', 3600));
    expect(await provider.getInstallationToken('fixed', 'one')).toBe('ghs_fixed_after');
    expect(await provider.getInstallationToken('owner', 'repo')).toBe('ghs_repo_after');
    expect(tokenRequests().at(-1)).toEqual({ installation_id: 100, repositories: ['repo'] });
    expect(mockRequest).toHaveBeenCalledTimes(6);
  });

  test('evicts both lookup and token caches for the repo', async () => {
    const provider = makeProvider();
    mockRequest
      .mockResolvedValueOnce({ status: 200, data: { id: 77 } })
      .mockResolvedValueOnce(tokenResponse('ghs_before', 3600));
    await provider.getInstallationToken('o', 'r');

    provider.invalidateRepo('o', 'r');

    // Next call should re-resolve install AND re-issue token (because both
    // caches were evicted in one call).
    mockRequest
      .mockResolvedValueOnce({ status: 200, data: { id: 88 } }) // potentially new id
      .mockResolvedValueOnce(tokenResponse('ghs_after', 3600));
    const after = await provider.getInstallationToken('o', 'r');
    expect(after).toBe('ghs_after');
  });

  test('default-install mode: invalidateRepo evicts the singleton token', async () => {
    const provider = makeProvider({ defaultInstallationId: 123 });
    provider.primeInstallationLookup('fixed', 'one', 123);
    mockRequest
      .mockResolvedValueOnce(tokenResponse('ghs_one', 3600))
      .mockResolvedValueOnce(tokenResponse('ghs_two', 3600));
    const first = await provider.getInstallationToken('fixed', 'one');
    expect(first).toBe('ghs_one');

    provider.invalidateRepo('o', 'r');

    const second = await provider.getInstallationToken('fixed', 'one');
    expect(second).toBe('ghs_two');
  });
});

describe('cache TTL boundaries', () => {
  test('T6: 1h lookupCache TTL — boundary just inside still serves cached, just outside re-queries', async () => {
    const baseTime = 1_700_000_000_000;
    let mockedNow = baseTime;
    // spyOn restores cleanly in afterEach via mockRestore; avoids direct
    // mutation of the Date.now reference.
    const nowSpy = spyOn(Date, 'now').mockImplementation(() => mockedNow);

    try {
      const provider = makeProvider();
      // First call populates lookup at t0.
      mockRequest
        .mockResolvedValueOnce({ status: 200, data: { id: 555 } })
        .mockResolvedValueOnce(tokenResponse('ghs_t0', 3600));
      await provider.getInstallationToken('o', 'r');
      expect(mockRequest).toHaveBeenCalledTimes(2);

      // Advance to t0 + 59min59s — should still hit the lookup cache.
      mockedNow = baseTime + 60 * 60 * 1000 - 1_000;
      mockRequest.mockResolvedValueOnce(tokenResponse('ghs_t59', 3600));
      const within = await provider.getInstallationToken('o', 'r');
      expect(within).toBe('ghs_t59');
      // Only +1 call (token re-issue because the previous token would be
      // within refresh buffer at this point). Lookup did NOT re-run.
      expect(mockRequest).toHaveBeenCalledTimes(3);

      // Advance to t0 + 1h + 1ms — must re-query the lookup endpoint. The
      // token cached at t0+59m59s expires at t0+1h59m59s, so at t0+1h+1ms
      // it's still fresh (5min refresh buffer doesn't trip). One new call
      // for the lookup; no new token issue.
      mockedNow = baseTime + 60 * 60 * 1000 + 1;
      mockRequest.mockResolvedValueOnce({ status: 200, data: { id: 555 } });
      await provider.getInstallationToken('o', 'r');
      expect(mockRequest).toHaveBeenCalledTimes(4);
    } finally {
      nowSpy.mockRestore();
    }
  });
});

describe('getOctokitForInstallation', () => {
  test('app-level and installation clients both call the configured API root', async () => {
    const provider = makeProvider({
      defaultInstallationId: 9,
      apiBaseUrl: 'https://ghe.example/api/v3',
    });
    await provider.getOctokitForInstallation('o', 'r');
    expect(octokitInits).toHaveLength(2);
    for (const init of octokitInits) {
      expect(init).toMatchObject({ baseUrl: 'https://ghe.example/api/v3' });
    }
  });

  test('returns same instance for same installation (memoised)', async () => {
    const provider = makeProvider({ defaultInstallationId: 9 });
    const a = await provider.getOctokitForInstallation('o', 'r');
    const b = await provider.getOctokitForInstallation('o', 'r');
    expect(a).toBe(b);
  });

  test('returns distinct instances for distinct installations (multi-install)', async () => {
    const provider = makeProvider();
    mockRequest
      .mockResolvedValueOnce({ status: 200, data: { id: 1 } })
      .mockResolvedValueOnce({ status: 200, data: { id: 2 } });

    const a = await provider.getOctokitForInstallation('alpha', 'r');
    const b = await provider.getOctokitForInstallation('beta', 'r');
    expect(a).not.toBe(b);
  });

  test('invalidateToken evicts the Octokit instance — next call constructs fresh', async () => {
    // Per-installation Octokit holds its own internal createAppAuth state.
    // After a 401 we MUST hand callers a brand-new Octokit; otherwise the
    // SDK's internal token cache could keep serving the dead token.
    const provider = makeProvider({ defaultInstallationId: 42 });
    const first = await provider.getOctokitForInstallation('o', 'r');
    provider.invalidateToken(42);
    const second = await provider.getOctokitForInstallation('o', 'r');
    expect(second).not.toBe(first);
  });

  test('invalidateRepo evicts the Octokit instance — next call constructs fresh', async () => {
    const provider = makeProvider();
    mockRequest.mockResolvedValueOnce({ status: 200, data: { id: 77 } });
    const first = await provider.getOctokitForInstallation('o', 'r');
    provider.invalidateRepo('o', 'r');
    mockRequest.mockResolvedValueOnce({ status: 200, data: { id: 77 } });
    const second = await provider.getOctokitForInstallation('o', 'r');
    expect(second).not.toBe(first);
  });
});
