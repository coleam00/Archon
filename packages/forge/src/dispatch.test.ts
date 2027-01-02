import { describe, expect, spyOn, test } from 'bun:test';
import { chmodSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { trackTempRoots } from '@archon/paths/test-utils';
import { discoverPlugins } from './discovery';
import { checkForgeAccess, dispatchForge } from './dispatch';
import { repoRefSchema, type RepoRef } from './identity';

const fixture = join(import.meta.dir, 'fixtures', 'test-plugin.ts');

test.each(['github.com', 'ghes.example.test'])(
  'retains HTTPS :443 authority from a released normalized resolver on %s',
  async host => {
    const discovery = await discoverPlugins({
      config: {
        ...config('normalized-resolve'),
        hosts: { [host]: 'test', [`${host}:443`]: 'test' },
      },
      env: {},
    });
    const plugin = discovery.plugins[0];
    for (const claims of [[host], [`${host}:443`], [host, `${host}:443`]]) {
      const selected = {
        ...discovery,
        byHost: new Map(claims.map(claim => [claim, plugin])),
      };
      const result = await dispatchForge(
        { operationId: 'compat', op: 'resolve', remote: `https://${host}:443/team/repo.git` },
        { discovery: selected, env: {} }
      );
      const repo: RepoRef = {
        host: `${host}:443`,
        path: 'team/repo',
        ...(claims.includes(`${host}:443`) ? {} : { claimHost: host }),
      };
      expect(result.response).toMatchObject({
        ok: true,
        result: { op: 'resolve', value: { kind: 'resolved', repo } },
      });
      if (
        !result.response.ok ||
        result.response.result.op !== 'resolve' ||
        result.response.result.value.kind !== 'resolved'
      )
        throw new Error('Expected repository');
      expect(result.response.result.value.repo).toEqual(repo);
      // The reference carries the claim alone: the marker an older binary derived is not written.
      expect(result.response.result.value.repo.hostClaim).toBeUndefined();
      const qualified = await dispatchForge(
        {
          operationId: 'qualified-compat',
          op: 'repo.labels.list',
          repo: JSON.parse(JSON.stringify(result.response.result.value.repo)),
        },
        { discovery: selected, env: {} }
      );
      expect(qualified.response).toMatchObject({
        ok: true,
        result: { op: 'repo.labels.list', value: { repo, labels: [] } },
      });
    }
  }
);

test('qualified operations use the retained claim and its credential configuration', async () => {
  const discovery = await discoverPlugins({
    config: {
      plugins: [
        {
          plugin: 'mutator',
          command: process.execPath,
          args: [join(import.meta.dir, 'fixtures', 'mutation-plugin.ts')],
        },
      ],
      hosts: { 'forge.example': { plugin: 'mutator', token_env: 'BARE_TOKEN' } },
      scanPath: false,
    },
    env: {},
  });
  const repo = repoRefSchema.parse(
    JSON.parse(
      JSON.stringify({
        host: 'forge.example:443',
        path: 'team/repo',
        claimHost: 'forge.example',
      })
    )
  );
  for (const request of [
    { operationId: 'labels', op: 'repo.labels.list', repo },
    { operationId: 'threads', op: 'pr.threads', ref: { repo, number: 1 } },
  ] as const) {
    const result = await dispatchForge(request, { discovery, env: { BARE_TOKEN: 'fixture' } });
    expect(result.response.ok).toBe(true);
    expect(result.credentialSource).toBe('BARE_TOKEN');
    expect(result.audit.target).toEqual('repo' in request ? repo : request.ref);
  }
  const missing = await dispatchForge(
    { operationId: 'missing', op: 'repo.labels.list', repo },
    { discovery, env: {} }
  );
  expect(missing.response).toMatchObject({ ok: false, error: { kind: 'no_credential' } });
  // A reference written before `claimHost` existed marks the same claim, so it decodes at the
  // boundary and reads through the bare host's plugin and credential.
  const marked = repoRefSchema.parse({ ...repo, claimHost: undefined, hostClaim: true });
  const legacy = await dispatchForge(
    { operationId: 'marked', op: 'repo.labels.list', repo: marked },
    { discovery, env: { BARE_TOKEN: 'fixture' } }
  );
  expect(legacy.response.ok).toBe(true);
  expect(legacy.credentialSource).toBe('BARE_TOKEN');
});

test.each([
  'forge.example',
  'forge.example:8443',
  'forge.example:443:443',
  'user@forge.example:443',
  'forge.example/path:443',
  'forge.example?query:443',
  'forge.example#fragment:443',
])('rejects a host claim marker on invalid authority %s', host => {
  expect(repoRefSchema.safeParse({ host, path: 'team/repo', hostClaim: true }).success).toBe(false);
});

test.each([false, 'true', { host: 'forge.example', transport: 'https' }])(
  'rejects a non-marker host claim %j',
  hostClaim => {
    expect(
      repoRefSchema.safeParse({ host: 'forge.example:443', path: 'team/repo', hostClaim }).success
    ).toBe(false);
  }
);
function config(mode = 'ok') {
  return {
    plugins: [{ plugin: 'test', command: process.execPath, args: [fixture, '--mode', mode] }],
    scanPath: false,
  };
}

describe('forge plugin discovery and dispatch', () => {
  test('does not discover for an absent or local resolve target', async () => {
    const result = await dispatchForge(
      { operationId: 'local', op: 'resolve', remote: '/tmp/repo' },
      {
        config: { plugins: [{ plugin: 'test', command: '/definitely/missing' }], scanPath: false },
      }
    );
    expect(result.response).toEqual({
      operationId: 'local',
      ok: true,
      result: { op: 'resolve', value: { kind: 'none', forge: 'none' } },
    });
    expect(result.plugin).toBeNull();
  });

  test('performs metadata before an operation and preserves correlation in audit', async () => {
    const discovery = await discoverPlugins({ config: config() });
    const result = await dispatchForge(
      { operationId: 'resolve-ü', op: 'resolve', remote: 'git@forge.example:team/repo.git' },
      { discovery }
    );
    expect(result.response).toEqual({
      operationId: 'resolve-ü',
      ok: true,
      result: { op: 'resolve', value: { kind: 'none', forge: 'none' } },
    });
    expect(result.plugin).toEqual({ name: 'test', version: '1.0.0' });
    expect(result.audit.operationId).toBe('resolve-ü');
    expect(result.audit.result).toEqual({
      operationId: 'resolve-ü',
      ok: true,
      result: { op: 'resolve', value: { kind: 'none', forge: 'none' } },
    });
  });

  test('returns malformed stdout and exit classes as distinct protocol/process failures', async () => {
    const malformedDiscovery = await discoverPlugins({
      config: config('malformed'),
    });
    const malformed = await dispatchForge(
      { operationId: 'bad', op: 'resolve', remote: 'https://forge.example/a' },
      { discovery: malformedDiscovery }
    );
    expect(malformed.response).toMatchObject({ ok: false, error: { kind: 'invalid_response' } });

    const processDiscovery = await discoverPlugins({
      config: config('token-error'),
    });
    const failed = await dispatchForge(
      { operationId: 'failed', op: 'resolve', remote: 'https://forge.example/a' },
      { discovery: processDiscovery }
    );
    expect(failed.response).toMatchObject({
      ok: false,
      error: { kind: 'process_failed', exitCode: 7 },
    });
  });

  test('a failed plugin that prints the address it was given shows no credential', async () => {
    const remote = 'https://user:synthetic-secret@forge.example/a/b';
    const { response } = await dispatchForge(
      { operationId: 'failed', op: 'resolve', remote },
      { discovery: await discoverPlugins({ config: config('remote-error') }) }
    );
    if (response.ok) throw new Error('expected the plugin to fail');
    expect(response.error.message).toContain('forge.example/a/b');
    expect(response.error.message).not.toContain('synthetic-secret');
  });

  test('does not execute an undeclared operation', async () => {
    const discovery = await discoverPlugins({
      config: config('unsupported'),
    });
    const result = await dispatchForge(
      { operationId: 'unsupported', op: 'resolve', remote: 'https://forge.example/a' },
      { discovery }
    );
    expect(result.response).toMatchObject({ ok: false, error: { kind: 'unsupported_op' } });
  });

  test('does not ask a plugin that resolves remotes only to resolve an issue or pull request URL', async () => {
    const discovery = await discoverPlugins({ config: config() });
    const result = await dispatchForge(
      { operationId: 'web', op: 'resolve', remote: 'https://forge.example/a/b/pull/1', web: true },
      { discovery }
    );
    expect(result.response).toMatchObject({
      ok: false,
      error: {
        kind: 'unsupported_op',
        message: expect.stringContaining('issue or pull request URL'),
      },
    });
  });

  test('rejects duplicate host claims', async () => {
    await expect(
      discoverPlugins({
        config: {
          plugins: [
            { plugin: 'test', command: process.execPath, args: [fixture] },
            { plugin: 'other', command: process.execPath, args: [fixture, '--name', 'other'] },
          ],
          scanPath: false,
        },
      })
    ).rejects.toThrow();
  });

  test('requires and remaps only a declared credential', async () => {
    const discovery = await discoverPlugins({
      config: config('token'),
      env: { ...process.env, TEST_FORGE_TOKEN: 'secret' },
    });
    const missing = await dispatchForge(
      {
        operationId: 'missing',
        op: 'checks.state',
        ref: { repo: { host: 'forge.example', path: 'a/b' }, number: 1 },
      },
      { discovery, env: {} }
    );
    expect(missing.response).toMatchObject({ ok: false, error: { kind: 'no_credential' } });
    const present = await dispatchForge(
      { operationId: 'present', op: 'resolve', remote: 'https://forge.example/a' },
      { discovery, env: { TEST_FORGE_TOKEN: 'secret' } }
    );
    expect(present.response.ok).toBe(true);
  });
});

test('does not accept a success response for a different operation', async () => {
  const discovery = await discoverPlugins({ config: config() });
  const result = await dispatchForge(
    {
      operationId: 'wrong-op',
      op: 'checks.state',
      ref: { repo: { host: 'forge.example', path: 'team/repo' }, number: 42 },
    },
    { discovery }
  );
  expect(result.response).toMatchObject({ ok: false, error: { kind: 'invalid_response' } });
});

test.each(['bad-protocol', 'bad-metadata'])('refuses %s before operation dispatch', async mode => {
  const result = await dispatchForge(
    { operationId: 'handshake', op: 'resolve', remote: 'https://forge.example/team/repo' },
    { config: config(mode) }
  );
  expect(result.response).toMatchObject({ ok: false, error: { kind: 'invalid_response' } });
});

test('refuses resolved identity that differs from the selected host', async () => {
  const discovery = await discoverPlugins({
    config: config('wrong-resolve'),
  });
  const result = await dispatchForge(
    { operationId: 'wrong-identity', op: 'resolve', remote: 'https://forge.example/a/b' },
    { discovery }
  );
  expect(result.response).toMatchObject({ ok: false, error: { kind: 'invalid_response' } });
  expect(result.audit.target).toBeNull();
});

test('an older plugin refuses new work-item capability before executing it', async () => {
  const discovery = await discoverPlugins({ config: config('malformed') });
  const repo = { host: 'forge.example', path: 'group/team/repo' };
  const result = await dispatchForge(
    {
      operationId: 'unsupported-create',
      op: 'workitem.create',
      repo,
      title: 'Title',
      marker: 'marker',
      body: 'marker\nBody',
    },
    { discovery }
  );
  expect(result.response).toMatchObject({
    ok: false,
    error: { kind: 'unsupported_op' },
    mutation: { outcome: 'refused', target: repo },
  });
});

test.each([
  ['github-origin', 'http://ghes.example.test:8080', 'http://ghes.example.test:8080'],
  ['other-origin', 'http://ghes.example.test:8080', 'absent'],
  ['other-origin', 'http://user:private@ghes.example.test:8080', 'absent'],
])(
  'scopes the configured GitHub origin to selected GitHub operations (%s)',
  async (mode, origin, expected) => {
    const result = await dispatchForge(
      { operationId: 'origin', op: 'resolve', remote: 'https://forge.example/team/repo' },
      { config: config(mode), env: { GITHUB_URL: origin } }
    );
    expect(result.response).toEqual({
      operationId: 'origin',
      ok: false,
      error: { kind: 'forge_error', message: `${expected} (resolve)` },
    });
  }
);

test.each([
  ['the plugin’s own directory', '/given', join('/given', 'test')],
  ['no directory, whatever the host’s environment names', undefined, 'absent'],
])('gives an operation %s', async (_, readCacheDir, expected) => {
  const result = await dispatchForge(
    { operationId: 'cache', op: 'resolve', remote: 'https://forge.example/team/repo' },
    { config: config('cache-dir'), env: { ARCHON_FORGE_CACHE_DIR: '/ambient' }, readCacheDir }
  );
  expect(result.response).toMatchObject({ error: { message: `${expected} (resolve)` } });
});

test('prints what a plugin that answered wrote to stderr, and nothing for a quiet one', async () => {
  const stderr = spyOn(process.stderr, 'write').mockImplementation(() => true);
  try {
    for (const mode of ['ok', 'degraded']) {
      const { response } = await dispatchForge(
        { operationId: mode, op: 'resolve', remote: 'https://forge.example/team/repo' },
        { config: config(mode), env: {} }
      );
      expect(response.ok).toBe(true);
    }
    expect(stderr.mock.calls.map(([line]) => line)).toEqual([
      'Forge plugin test: cache not updated\n',
    ]);
  } finally {
    stderr.mockRestore();
  }
});

const trackTempRoot = trackTempRoots();

/** A directory holding `archon-forge-test`, a script that runs the fixture without the operation. */
function scannedFixtureDir(): string {
  const dir = trackTempRoot(mkdtempSync(join(tmpdir(), 'forge-remedy-')));
  const executable = join(dir, 'archon-forge-test');
  writeFileSync(
    executable,
    `#!/bin/sh\nexec "${process.execPath}" --no-env-file "${fixture}" --mode unsupported "$@"\n`
  );
  chmodSync(executable, 0o755);
  return dir;
}

// The generic unsupported_op remedy names what runs the plugin, never a configured entry's
// args, and leaves who owns it to `archon plugin list`.
test.skipIf(process.platform === 'win32').each([
  [
    'plugins-directory',
    (dir: string) => ({ pluginsDir: dir }),
    (dir: string) => [join(dir, 'archon-forge-test'), '`archon plugin update <id>`', 'replace it'],
  ],
  [
    'plugin-dir',
    (dir: string) => ({ config: { pluginDirs: [dir], scanPath: false } }),
    (dir: string) => [join(dir, 'archon-forge-test'), '`archon plugin update <id>`', 'replace it'],
  ],
  [
    'configured',
    () => ({
      config: {
        plugins: [
          {
            plugin: 'test',
            command: process.execPath,
            args: [fixture, '--mode', 'unsupported', '--api-key=sentinel-secret'],
          },
        ],
        scanPath: false,
      },
    }),
    () => ['`forge` entry for plugin test', '`archon plugin update <id>`', 'replace it'],
  ],
  [
    'source',
    () => ({
      config: { scanPath: false },
      sourcePlugins: [
        { name: 'test', command: process.execPath, args: [fixture, '--mode', 'unsupported'] },
      ],
    }),
    () => ['Update Archon'],
  ],
] as const)(
  'an unsupported_op remedy for a plugin from %s names what runs it',
  async (_origin, options, says) => {
    const dir = scannedFixtureDir();
    const check = await checkForgeAccess(
      { host: 'forge.example', operations: ['pr.merge'] },
      { ...options(dir), env: {} }
    );
    if (check.ok) throw new Error('Expected a refusal');
    expect(check.error.kind).toBe('unsupported_op');
    for (const text of says(dir)) expect(check.remedy).toContain(text);
    expect(check.remedy).not.toContain('sentinel-secret');
  }
);

test('a configured plugin that fails gives a next step, without its output or its args', async () => {
  const code = "console.log('sentinel-out'); console.error('sentinel-err'); process.exit(3)";
  const check = await checkForgeAccess(
    { host: 'github.com', operations: [] },
    {
      config: {
        hosts: {
          'forge.example': {
            plugin: 'broken',
            command: process.execPath,
            args: ['--no-env-file', '-e', code],
          },
        },
        scanPath: false,
      },
      env: {},
    }
  );
  expect(check).toMatchObject({
    ok: false,
    error: { kind: 'process_failed', message: expect.stringContaining('broken') },
    remedy: expect.stringContaining('broken'),
  });
  expect(JSON.stringify(check)).not.toContain('sentinel');
});

describe('an operation refused as no_credential gives the remedy of the check', () => {
  const repo = { host: 'forge.example', path: 'a/b' };
  const ownText = 'Connect your fixture login.';

  async function discoverToken(tokenEnv?: string) {
    const discovery = await discoverPlugins({ config: config('token'), env: {} });
    const [plugin] = discovery.plugins;
    if (!plugin) throw new Error('Expected the fixture plugin');
    const stated = {
      ...plugin,
      metadata: { ...plugin.metadata, remedies: { no_credential: ownText } },
    };
    return {
      ...discovery,
      plugins: [stated],
      byHost: new Map([['forge.example', stated]]),
      pluginTokenEnv: new Map(tokenEnv ? [['test', tokenEnv]] : []),
    };
  }

  test.each([
    ["the plugin's own variables", undefined, [ownText], []],
    ['another token_env', 'OTHER_TOKEN', ['Set OTHER_TOKEN'], [ownText, 'TEST_FORGE_TOKEN']],
    // The plugin's text may warn against setting its own variable, so it is kept.
    [
      'a token_env the plugin declares',
      'TEST_FORGE_TOKEN',
      ['TEST_FORGE_TOKEN', ownText],
      ['Set '],
    ],
  ])('with %s', async (_, tokenEnv, says, omits) => {
    const discovery = await discoverToken(tokenEnv);
    const refused = await dispatchForge(
      { operationId: 'refused', op: 'checks.state', ref: { repo, number: 1 } },
      { discovery, env: {} }
    );
    expect(refused.response).toMatchObject({ ok: false, error: { kind: 'no_credential' } });
    for (const text of says) expect(refused.remedy).toContain(text);
    for (const text of omits) expect(refused.remedy).not.toContain(text);
    expect(
      await checkForgeAccess({ repo, operations: ['checks.state'] }, { discovery, env: {} })
    ).toMatchObject({ ok: false, remedy: refused.remedy });
    expect(JSON.stringify(refused.audit)).not.toContain(ownText);
  });

  test('when the plugin itself finds no login', async () => {
    const options = { config: config('no-login'), env: {} };
    const refused = await dispatchForge(
      {
        operationId: 'no-login',
        op: 'pr.view',
        selector: { kind: 'number', ref: { repo, number: 1 } },
      },
      options
    );
    expect(refused.response).toMatchObject({ ok: false, error: { kind: 'no_credential' } });
    expect(refused.remedy).toContain('Supply the credential plugin test reads');
    expect(await checkForgeAccess({ repo, operations: ['pr.view'] }, options)).toMatchObject({
      ok: false,
      error: { kind: 'no_credential' },
      remedy: refused.remedy,
    });
  });

  test('and a failure of any other kind gives none', async () => {
    const failed = await dispatchForge(
      { operationId: 'other', op: 'checks.state', ref: { repo, number: 1 } },
      { discovery: await discoverToken(), env: { TEST_FORGE_TOKEN: 'secret' } }
    );
    expect(failed.response).toMatchObject({ ok: false, error: { kind: 'invalid_response' } });
    expect(failed.remedy).toBeUndefined();
  });
});
