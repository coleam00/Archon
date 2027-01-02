/**
 * Tests for the GitHub App auth module, against a GitHub server in this process: every call goes
 * over HTTP through the shared client, and the server checks each App assertion's signature and
 * times as GitHub does. The clock is the test's, so expiry and waits take no time.
 */
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  spyOn,
  test,
} from 'bun:test';
import { createPublicKey, generateKeyPairSync, verify } from 'node:crypto';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { githubRefusal, githubSend } from './github-client';
import { setLogSink } from '@archon/paths';
import { redactCredentialValues } from '@archon/paths/credential-redaction';
import { createGitHubAppAuthProvider } from './auth';
import { loadAppPrivateKey } from './private-key';
import { AppNotInstalledError, AppPrivateKeyError, OutsideTokenReachError } from './errors';
import type { TokenReach, TokenReachResolver } from './types';

const REAL_PEM =
  '-----BEGIN RSA PRIVATE KEY-----\nMIIBOgIBAAJBAKj34GkxFhD90vcNLYLInFEX6Ppy1tPf9Cnzj4p4WGeKLs1Pt8Qu\n-----END RSA PRIVATE KEY-----';

const { privateKey: appKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const pem = (type: 'pkcs1' | 'pkcs8'): string => appKey.export({ type, format: 'pem' }).toString();

const MINUTE = 60_000;
let now = 0;
let nowSpy: ReturnType<typeof spyOn>;
/** The waits the provider asked for; each moves the clock. */
let waits: number[] = [];

/** What the fake GitHub holds and answers; each test sets what it needs. */
let github: ReturnType<typeof newGitHub>;
function newGitHub() {
  return {
    /** Every request, in order: `GET /repos/o/r/installation`. */
    requests: [] as string[],
    /** The body of every token request, with the installation it names. */
    tokenRequests: [] as { installation: number; repositories?: string[] }[],
    assertions: [] as string[],
    installationOf: (_repository: string): number => 99,
    /** Statuses the next lookups, token requests and API calls are refused with. */
    refuseLookups: [] as number[],
    refuseTokens: [] as number[],
    /** Refuses an API call's token with 401. */
    refusesToken: (_token: string): boolean => false,
    tokenLifetimeMs: 60 * MINUTE,
    /** How far GitHub's clock is ahead of the test's. */
    clockAheadMs: 0,
  };
}

function refuse(status: number, message = 'refused'): Response {
  return Response.json({ message }, { status, headers: { date: githubDate() } });
}
const githubDate = (): string => new Date(now + github.clockAheadMs).toUTCString();

/** Whether GitHub takes the assertion: the App's signature, issued by now, ending within 10 min. */
function acceptsAssertion(jwt: string): boolean {
  const [header = '', claims = '', signature = ''] = jwt.split('.');
  const signed = verify(
    'sha256',
    Buffer.from(`${header}.${claims}`),
    createPublicKey(appKey),
    Buffer.from(signature, 'base64url')
  );
  const { iat, exp, iss } = JSON.parse(Buffer.from(claims, 'base64url').toString());
  const seconds = Math.floor((now + github.clockAheadMs) / 1000);
  return signed && iss === '12345' && iat <= seconds && exp > seconds && exp <= seconds + 600;
}

async function answer(request: Request): Promise<Response> {
  const path = new URL(request.url).pathname;
  github.requests.push(`${request.method} ${path}`);
  const bearer = (request.headers.get('authorization') ?? '').replace('Bearer ', '');
  const lookup = /^\/repos\/([^/]+\/[^/]+)\/installation$/.exec(path);
  const mint = /^\/app\/installations\/(\d+)\/access_tokens$/.exec(path);
  if (!lookup && !mint)
    return github.refusesToken(bearer)
      ? refuse(401, 'Bad credentials')
      : Response.json({ servedTo: bearer });
  github.assertions.push(bearer);
  if (!acceptsAssertion(bearer)) return refuse(401, 'A JSON web token could not be decoded');
  if (lookup) {
    const status = github.refuseLookups.shift();
    return status
      ? refuse(status)
      : Response.json({ id: github.installationOf((lookup[1] ?? '').toLowerCase()) });
  }
  const body = await request.text();
  const installation = Number(mint?.[1]);
  github.tokenRequests.push({ installation, ...(body ? JSON.parse(body) : {}) });
  const status = github.refuseTokens.shift();
  if (status) return refuse(status);
  return Response.json(
    {
      token: `ghs_${String(installation)}_${String(github.tokenRequests.length)}`,
      expires_at: new Date(now + github.tokenLifetimeMs).toISOString(),
    },
    { status: 201 }
  );
}

let server: ReturnType<typeof Bun.serve>;
beforeAll(() => {
  server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: answer });
});
afterAll(() => server.stop(true));
beforeEach(() => {
  now = 1_700_000_000_000;
  waits = [];
  github = newGitHub();
  nowSpy = spyOn(Date, 'now').mockImplementation(() => now);
});
afterEach(() => {
  nowSpy.mockRestore();
});

function makeProvider(
  opts: { defaultInstallationId?: number; reach?: TokenReachResolver; privateKey?: string } = {}
) {
  return createGitHubAppAuthProvider(
    {
      appId: '12345',
      privateKey: opts.privateKey ?? pem('pkcs1'),
      slug: 'archon-test',
      defaultInstallationId: opts.defaultInstallationId,
      apiBaseUrl: server.url.origin,
    },
    opts.reach ?? (async () => []),
    async ms => {
      waits.push(ms);
      now += ms;
    }
  );
}

/** One API call as the adapter makes it; answers with the token GitHub served it to. */
async function callApi(token: string): Promise<string> {
  const response = await githubSend(fetch, token, `${server.url.origin}/repos/o/r`);
  if (!response.ok) throw await githubRefusal(response);
  return ((await response.json()) as { servedTo: string }).servedTo;
}
const apiCalls = (): number => github.requests.filter(line => line === 'GET /repos/o/r').length;

describe('loadAppPrivateKey', () => {
  const KEYS = ['GITHUB_APP_PRIVATE_KEY', 'GITHUB_APP_PRIVATE_KEY_PATH'] as const;
  const saved = KEYS.map(key => [key, process.env[key]] as const);

  beforeEach(() => {
    for (const key of KEYS) delete process.env[key];
  });

  // Key by key: `process.env` itself ignores case on Windows, and a copy put in its place would
  // hide `Path` from every later test file in this process.
  afterEach(() => {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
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

describe('App assertion', () => {
  test.each(['pkcs1', 'pkcs8'] as const)('GitHub accepts one signed with a %s key', async type => {
    const provider = makeProvider({ privateKey: pem(type) });
    expect(await provider.getInstallationToken('o', 'r')).toBe('ghs_99_1');
  });

  test.each([
    ['ahead of', -5 * MINUTE],
    ['behind', 30 * MINUTE],
  ])('is signed once more for GitHub’s time when this clock is %s it', async (_name, ahead) => {
    github.clockAheadMs = ahead;
    expect(await makeProvider().getInstallationToken('o', 'r')).toBe('ghs_99_1');
    // Lookup and token request, each refused once and corrected.
    expect(github.requests).toHaveLength(4);
  });

  test('refused with the clocks in agreement, it is not sent again', async () => {
    github.refuseLookups = [401];
    await expect(makeProvider().getInstallationToken('o', 'r')).rejects.toMatchObject({
      status: 401,
      message: 'refused',
    });
    expect(github.requests).toHaveLength(1);
  });
});

describe('getInstallationToken', () => {
  test('serves lookup and token from the cache until five minutes before expiry', async () => {
    const provider = makeProvider();
    provider.primeInstallationLookup('o', 'r', 99);
    github.tokenLifetimeMs = 40 * MINUTE;
    expect(await provider.getInstallationToken('o', 'r')).toBe('ghs_99_1');
    now += 34 * MINUTE;
    expect(await provider.getInstallationToken('o', 'r')).toBe('ghs_99_1');
    now += 1 * MINUTE;
    expect(await provider.getInstallationToken('o', 'r')).toBe('ghs_99_2');
    expect(github.requests).toHaveLength(2);
  });

  test('verifies installation access even with a default installation', async () => {
    const provider = makeProvider({ defaultInstallationId: 555 });
    await provider.getInstallationToken('owner', 'repo');
    expect(github.requests[0]).toBe('GET /repos/owner/repo/installation');
    expect(github.tokenRequests).toEqual([{ installation: 99, repositories: ['repo'] }]);
  });

  test('a minted token is masked in every later redaction', async () => {
    const token = await makeProvider().getInstallationToken('o', 'r');
    expect(redactCredentialValues(`push with ${token}`)).toBe('push with [REDACTED]');
  });

  test('a token request GitHub fails with a 5xx is tried again', async () => {
    github.refuseTokens = [503];
    await makeProvider().getInstallationToken('o', 'r');
    expect(github.tokenRequests).toHaveLength(2);
    expect(waits).toEqual([200]);
  });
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

    expect(await provider.getInstallationToken('acme', 'factory')).toBe('ghs_7_1');
    expect(github.tokenRequests).toEqual([
      { installation: 7, repositories: ['Docs', 'factory', 'widgets'] },
    ]);
  });

  test("the project owner's owner/* mints a token for the whole installation", async () => {
    const provider = makeProvider({ reach: async () => [{ kind: 'owner', owner: 'ACME' }] });
    provider.primeInstallationLookup('acme', 'tools', 7);

    expect(await provider.getInstallationToken('acme', 'tools')).toBe('ghs_7_1');
    expect(github.tokenRequests).toEqual([{ installation: 7 }]);
  });

  test('a changed reach mints a new token instead of serving the cached one', async () => {
    let reach: Awaited<ReturnType<TokenReachResolver>> = [];
    const provider = makeProvider({ reach: async () => reach });
    provider.primeInstallationLookup('acme', 'factory', 7);

    expect(await provider.getInstallationToken('acme', 'factory')).toBe('ghs_7_1');
    reach = [{ kind: 'owner', owner: 'acme' }];
    expect(await provider.getInstallationToken('acme', 'factory')).toBe('ghs_7_2');
  });

  test('a listed repository the App cannot reach fails the token', async () => {
    const provider = makeProvider({
      reach: async () => [{ kind: 'repository', owner: 'acme', repo: 'gone' }],
    });
    provider.primeInstallationLookup('acme', 'factory', 7);
    github.refuseLookups = [404];

    await expect(provider.getInstallationToken('acme', 'factory')).rejects.toBeInstanceOf(
      AppNotInstalledError
    );
    expect(github.tokenRequests).toEqual([]);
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

    expect(
      await provider.getProjectToken(
        { kind: 'repository', owner: 'ACME', repo: 'Factory' },
        { owner: 'acme', repo: 'WIDGETS' }
      )
    ).toBe('ghs_7_1');
    expect(github.tokenRequests).toEqual([
      { installation: 7, repositories: ['Factory', 'Widgets'] },
    ]);
  });

  test("a repository the project's reach does not cover is refused before any lookup or token", async () => {
    const provider = makeProvider({
      reach: async () => [{ kind: 'repository', owner: 'acme', repo: 'widgets' }],
    });
    await expect(
      provider.getProjectToken(factory, { owner: 'acme', repo: 'secrets' })
    ).rejects.toBeInstanceOf(OutsideTokenReachError);
    expect(github.requests).toEqual([]);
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
    const folder = { kind: 'folder' as const, slug: 'services' };

    expect(await provider.getProjectToken(folder, { owner: 'acme', repo: 'api' })).toBe('ghs_7_1');
    expect(keys).toEqual(['_folder/services']);
    expect(github.tokenRequests).toEqual([{ installation: 7, repositories: ['api', 'web'] }]);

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

    expect(await provider.getProjectToken(factory, { owner: 'Partner', repo: 'API' })).toBe(
      'ghs_8_1'
    );
    expect(github.tokenRequests).toEqual([{ installation: 8, repositories: ['api', 'sdk'] }]);
  });

  test("another owner's owner/* reaches any of its repositories with its whole installation", async () => {
    const provider = makeProvider({ reach: async () => [{ kind: 'owner', owner: 'partner' }] });
    provider.primeInstallationLookup('partner', 'anything', 8);

    expect(await provider.getProjectToken(factory, { owner: 'partner', repo: 'anything' })).toBe(
      'ghs_8_1'
    );
    expect(github.tokenRequests).toEqual([{ installation: 8 }]);
  });
});

describe('installation lookup', () => {
  const lookups = (): number =>
    github.requests.filter(line => line.endsWith('/installation')).length;

  test('is kept for an hour, whatever the case of the names', async () => {
    const provider = makeProvider();
    await provider.getInstallationToken('Owner', 'Repo');
    now += 60 * MINUTE - 1;
    await provider.getInstallationToken('owner', 'repo');
    expect(lookups()).toBe(1);
    now += 1;
    await provider.getInstallationToken('owner', 'repo');
    expect(lookups()).toBe(2);
  });

  test('throws AppNotInstalledError on 404', async () => {
    github.refuseLookups = [404];
    await expect(makeProvider().getInstallationToken('missing', 'repo')).rejects.toBeInstanceOf(
      AppNotInstalledError
    );
  });

  test('is tried three times on a 5xx, then fails with it', async () => {
    const provider = makeProvider();
    github.refuseLookups = [500];
    expect(await provider.getInstallationToken('o', 'r')).toBe('ghs_99_1');
    github.refuseLookups = [502, 502, 502];
    await expect(provider.getInstallationToken('o', 'other')).rejects.toMatchObject({
      status: 502,
    });
    expect(lookups()).toBe(5);
  });

  test('primed from a webhook payload, it is not made', async () => {
    const provider = makeProvider({ defaultInstallationId: 555 });
    provider.primeInstallationLookup('Owner', 'Repo', 7);
    await provider.getInstallationToken('owner', 'repo');
    expect(lookups()).toBe(0);
    expect(github.tokenRequests).toEqual([{ installation: 7, repositories: ['repo'] }]);
  });

  test('expired and failing with a 5xx, serves the old id without waiting until GitHub recovers', async () => {
    const provider = makeProvider();
    await provider.getInstallationToken('o', 'r');
    now += 61 * MINUTE;
    github.refuseLookups = [500];
    github.installationOf = () => 77;
    await provider.getInstallationToken('o', 'r');
    expect(waits).toEqual([]);
    await provider.getInstallationToken('o', 'r');
    expect(github.tokenRequests.map(request => request.installation)).toEqual([99, 99, 77]);
  });

  test('expired and answered 404, throws AppNotInstalledError instead of serving the old id', async () => {
    const provider = makeProvider();
    await provider.getInstallationToken('o', 'r');
    now += 61 * MINUTE;
    github.refuseLookups = [404];
    await expect(provider.getInstallationToken('o', 'r')).rejects.toBeInstanceOf(
      AppNotInstalledError
    );
  });
});

describe('withApiToken', () => {
  test('uses the fixed installation when one is configured, with its whole reach', async () => {
    const provider = makeProvider({ defaultInstallationId: 555 });
    expect(await provider.withApiToken('o', 'r', callApi)).toBe('ghs_555_1');
    expect(github.tokenRequests).toEqual([{ installation: 555 }]);
    expect(github.requests).not.toContain('GET /repos/o/r/installation');
  });

  test('uses each repository’s own installation otherwise', async () => {
    github.installationOf = repository => (repository === 'alpha/r' ? 1 : 2);
    const provider = makeProvider();
    expect(await provider.withApiToken('alpha', 'r', callApi)).toBe('ghs_1_1');
    expect(await provider.withApiToken('beta', 'r', callApi)).toBe('ghs_2_2');
    expect(await provider.withApiToken('alpha', 'r', callApi)).toBe('ghs_1_1');
  });

  test('a token GitHub has not spread yet is tried again, not replaced', async () => {
    github.refusesToken = () => now < 1_700_000_000_000 + 2_000;
    expect(await makeProvider().withApiToken('o', 'r', callApi)).toBe('ghs_99_1');
    expect(waits).toEqual([1000, 2000]);
    expect(github.tokenRequests).toHaveLength(1);
  });

  test('one 401 on a token in use leads to one new token and one more call', async () => {
    const provider = makeProvider();
    await provider.withApiToken('o', 'r', callApi);
    now += 10 * MINUTE;
    // The App was reinstalled: the old token is dead and the installation has a new id.
    github.refusesToken = token => token === 'ghs_99_1';
    github.installationOf = () => 100;
    expect(await provider.withApiToken('o', 'r', callApi)).toBe('ghs_100_2');
    expect(apiCalls()).toBe(3);
    expect(waits).toEqual([]);
  });

  test('a 401 that stays ends after one refresh, and every cached token of the repository is gone', async () => {
    const provider = makeProvider({ defaultInstallationId: 555 });
    const fixed = await provider.withApiToken('o', 'r', callApi);
    const own = await provider.getInstallationToken('o', 'r');
    now += 10 * MINUTE;
    github.refusesToken = () => true;
    await expect(provider.withApiToken('o', 'r', callApi)).rejects.toMatchObject({
      status: 401,
      message: 'Bad credentials',
    });
    // The old token once; the new one until it can no longer be too new.
    expect(waits).toEqual([1000, 2000, 3000]);
    expect(apiCalls()).toBe(1 + 1 + 4);
    expect(github.tokenRequests).toHaveLength(3);
    expect(await provider.getInstallationToken('o', 'r')).not.toBe(own);
    expect(fixed).toBe('ghs_555_1');
  });

  test('any other refusal is thrown at once', async () => {
    const provider = makeProvider();
    const refusal = provider.withApiToken('o', 'r', async () => {
      throw await githubRefusal(refuse(403, 'Resource not accessible by integration'));
    });
    await expect(refusal).rejects.toMatchObject({ status: 403 });
    expect(github.tokenRequests).toHaveLength(1);
    expect(waits).toEqual([]);
  });
});

describe('withRepositoryToken', () => {
  test('mints for the repository only', async () => {
    const provider = makeProvider({ defaultInstallationId: 555 });
    expect(await provider.withRepositoryToken('o', 'r', callApi)).toBe('ghs_99_1');
    expect(github.tokenRequests).toEqual([{ installation: 99, repositories: ['r'] }]);
  });

  test('after an uninstall, the 401 on the cached token ends in AppNotInstalledError', async () => {
    const provider = makeProvider();
    await provider.withRepositoryToken('o', 'r', callApi);
    now += 10 * MINUTE;
    github.refusesToken = () => true;
    github.refuseLookups = [404];
    await expect(provider.withRepositoryToken('o', 'r', callApi)).rejects.toBeInstanceOf(
      AppNotInstalledError
    );
  });
});

test('no log line or error holds a token or a signed assertion', async () => {
  let logged = '';
  const previous = setLogSink(line => {
    logged += line;
  });
  const thrown: unknown[] = [];
  try {
    const provider = makeProvider();
    github.refusesToken = () => true;
    await provider.withApiToken('o', 'r', callApi).catch(err => thrown.push(err));
    github.refuseTokens = [403];
    github.refuseLookups = [401];
    await provider.getInstallationToken('o', 'other').catch(err => thrown.push(err));
    await provider.getInstallationToken('o', 'other').catch(err => thrown.push(err));
  } finally {
    setLogSink(previous);
  }
  expect(thrown).toHaveLength(3);
  expect(logged).toContain('github_auth.token_refresh_retry_failed');
  const printed = logged + thrown.map(err => Bun.inspect(err)).join('\n');
  expect(github.assertions.length).toBeGreaterThan(3);
  for (const secret of [...github.assertions, 'ghs_99_1', 'ghs_99_2'])
    expect(printed.includes(secret)).toBe(false);
});
