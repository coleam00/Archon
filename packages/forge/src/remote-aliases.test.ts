import { expect, test } from 'bun:test';
import { join } from 'node:path';
import { discoverPlugins } from './discovery';
import { checkForgeAccess, dispatchForge, repoCredentialSource } from './dispatch';
import { forgeOperationAuditSchema, type PluginMetadata } from './operations';
import type { ForgePluginConfig } from './plugin-config';
import { repoRefSchema, type RepoRef } from './identity';

const metadata = {
  protocol: 1 as const,
  name: 'test',
  version: '1',
  forge: 'test',
  hosts: ['forge.example'],
  remoteAliases: {
    'SSH.Forge.Example': 'Forge.Example',
    'ssh.forge.example:443': 'forge.example',
  },
  capabilities: ['resolve', 'repo.labels.list', 'pr.view'],
  token_env: ['CANONICAL_TOKEN'],
};

function config(
  plugins: PluginMetadata[],
  hosts: ForgePluginConfig['hosts'] = {},
  resolvedRepo?: RepoRef,
  credentials: Record<string, string> = {}
): ForgePluginConfig {
  return {
    plugins: plugins.map(plugin => ({
      plugin: plugin.name,
      command: process.execPath,
      args: [
        join(import.meta.dir, 'fixtures/remote-alias-plugin.ts'),
        JSON.stringify(plugin),
        JSON.stringify(resolvedRepo ?? { host: plugin.hosts[0] ?? '', path: 'team/repo' }),
        JSON.stringify(credentials),
      ],
    })),
    hosts,
    scanPath: false,
  };
}

test.each(
  ['metadata host', 'configured host', 'alias'].flatMap(claim =>
    [false, true].map(reversed => ({ claim, reversed }))
  )
)(
  'refuses a remote alias colliding with another plugin’s $claim (reversed: $reversed)',
  async ({ claim, reversed }) => {
    const other: PluginMetadata = {
      ...metadata,
      name: 'other',
      hosts: [claim === 'metadata host' ? 'SSH.FORGE.EXAMPLE' : 'other.example'],
      remoteAliases: claim === 'alias' ? { 'SSH.FORGE.EXAMPLE': 'other.example' } : {},
    };
    await expect(
      discoverPlugins({
        config: config(
          reversed ? [other, metadata] : [metadata, other],
          claim === 'configured host' ? { 'SSH.FORGE.EXAMPLE': 'other' } : {}
        ),
        env: {},
      })
    ).rejects.toMatchObject({ kind: 'duplicate_host' });
  }
);

test('refuses conflicting case-insensitive aliases within one plugin', async () => {
  await expect(
    discoverPlugins({
      config: config([
        {
          ...metadata,
          hosts: ['forge.example', 'other.example'],
          remoteAliases: {
            'SSH.Forge.Example': 'forge.example',
            'ssh.forge.example': 'other.example',
          },
        },
      ]),
      env: {},
    })
  ).rejects.toMatchObject({ kind: 'duplicate_host' });
});

test.each(['unclaimed.example', 'other.example', 'ssh.forge.example'])(
  'refuses an alias whose canonical host %s is not served by its plugin',
  async canonical => {
    await expect(
      discoverPlugins({
        config: config([
          {
            ...metadata,
            remoteAliases: { 'ssh.forge.example': 'forge.example', 'alternate.example': canonical },
          },
          { ...metadata, name: 'other', hosts: ['other.example'], remoteAliases: {} },
        ]),
        env: {},
      })
    ).rejects.toMatchObject({ kind: 'invalid_response' });
  }
);

test.each([false, true].map(reversed => ({ reversed })))(
  'refuses aliases that chain into two identities (reversed: $reversed)',
  async ({ reversed }) => {
    const declared = {
      'ssh.forge.example': 'forge.example',
      'forge.example': 'archive.example',
    };
    await expect(
      discoverPlugins({
        config: config([
          {
            ...metadata,
            hosts: ['forge.example', 'archive.example'],
            remoteAliases: reversed
              ? { 'forge.example': 'archive.example', 'ssh.forge.example': 'forge.example' }
              : declared,
          },
        ]),
        env: {},
      })
    ).rejects.toMatchObject({ kind: 'invalid_response' });
  }
);

test('an alias may target a configured host served by the same plugin', async () => {
  const discovery = await discoverPlugins({
    config: config(
      [{ ...metadata, remoteAliases: { 'ssh.forge.example': 'configured.example' } }],
      { 'configured.example': 'test' }
    ),
    env: {},
  });
  expect(discovery.remoteAliases.get('ssh.forge.example')).toBe('configured.example');
  expect(discovery.byHost.get('configured.example')?.metadata.name).toBe('test');
  expect(discovery.byHost.has('ssh.forge.example')).toBe(false);
});

test('alias resolution retains canonical identity, and the claim an authority holds selects its credential', async () => {
  const discovery = await discoverPlugins({
    config: config(
      [metadata],
      {
        'forge.example': { plugin: 'test', token_env: 'CANONICAL_TOKEN' },
        'ssh.forge.example': { plugin: 'test', token_env: 'ALIAS_TOKEN' },
      },
      undefined,
      { 'forge.example': 'canonical-secret', 'ssh.forge.example': 'alias-secret' }
    ),
    env: {},
  });
  const env = { CANONICAL_TOKEN: 'canonical-secret', ALIAS_TOKEN: 'alias-secret' };
  const repo = { host: 'forge.example', path: 'team/repo' };
  for (const [remote, claim, token, retained] of [
    [
      'git@SSH.Forge.Example:team/repo.git',
      'ssh.forge.example',
      'ALIAS_TOKEN',
      'ssh.forge.example',
    ],
    [
      'ssh://git@ssh.forge.example:443/team/repo.git',
      'forge.example',
      'CANONICAL_TOKEN',
      undefined,
    ],
  ] as const) {
    const resolvedRepo = retained === undefined ? repo : { ...repo, claimHost: retained };
    const resolved = await dispatchForge(
      { operationId: 'alias', op: 'resolve', remote },
      { discovery, env }
    );
    expect(resolved.response).toMatchObject({
      ok: true,
      result: { op: 'resolve', value: { kind: 'resolved', repo: resolvedRepo } },
    });
    expect(resolved.plugin).toEqual({ name: 'test', version: '1' });
    expect(resolved.audit.target).toEqual(resolvedRepo);
    if (
      !resolved.response.ok ||
      resolved.response.result.op !== 'resolve' ||
      resolved.response.result.value.kind !== 'resolved'
    ) {
      throw new Error('Expected a resolved repository');
    }
    expect(resolved.response.result.value.repo).toEqual(resolvedRepo);
    const read = await dispatchForge(
      { operationId: 'labels', op: 'repo.labels.list', repo: resolved.response.result.value.repo },
      { discovery, env }
    );
    expect(read.response).toMatchObject({
      ok: true,
      result: { op: 'repo.labels.list', value: { repo: resolvedRepo } },
    });
    expect(read.credentialSource).toBe(token);
    const checked = await checkForgeAccess(
      { remote, operations: ['repo.labels.list'] },
      { discovery, env }
    );
    expect(checked).toEqual({
      ok: true,
      host: claim,
      plugin: { name: 'test', version: '1' },
      credentialSource: token,
    });
  }
  expect(repoCredentialSource(repo, discovery)?.names).toEqual(['CANONICAL_TOKEN']);
});

test('an exact claim on an aliased authority keeps its credential while identity stays canonical', async () => {
  const discovery = await discoverPlugins({
    config: config(
      [
        {
          ...metadata,
          hosts: ['github.com'],
          remoteAliases: { 'ssh.github.com': 'github.com', 'ssh.github.com:443': 'github.com' },
          token_env: ['GH_TOKEN'],
        },
      ],
      {
        'github.com': { plugin: 'test', token_env: 'GH_TOKEN' },
        'ssh.github.com:443': { plugin: 'test', token_env: 'SSH_TOKEN' },
      },
      undefined,
      { 'github.com': 'canonical-secret', 'ssh.github.com:443': 'exact-secret' }
    ),
    env: {},
  });
  const env = { GH_TOKEN: 'canonical-secret', SSH_TOKEN: 'exact-secret' };
  const repo = { host: 'github.com', path: 'team/repo' };
  const exact = { ...repo, claimHost: 'ssh.github.com:443' };
  const remote = 'ssh://git@ssh.github.com:443/team/repo.git';
  const resolved = await dispatchForge(
    { operationId: 'exact-alias', op: 'resolve', remote },
    { discovery, env }
  );
  expect(resolved.plugin).toEqual({ name: 'test', version: '1' });
  expect(resolved.response).toMatchObject({
    ok: true,
    result: { op: 'resolve', value: { kind: 'resolved', repo: exact } },
  });
  if (
    !resolved.response.ok ||
    resolved.response.result.op !== 'resolve' ||
    resolved.response.result.value.kind !== 'resolved'
  ) {
    throw new Error('Expected a resolved repository');
  }
  expect(resolved.response.result.value.repo).toEqual(exact);
  expect(
    await checkForgeAccess({ remote, operations: ['repo.labels.list'] }, { discovery, env })
  ).toEqual({
    ok: true,
    host: 'ssh.github.com:443',
    plugin: { name: 'test', version: '1' },
    credentialSource: 'SSH_TOKEN',
  });
  const exactRead = await dispatchForge(
    {
      operationId: 'exact-read',
      op: 'repo.labels.list',
      repo: resolved.response.result.value.repo,
    },
    { discovery, env }
  );
  expect(exactRead.response.ok).toBe(true);
  expect(exactRead.credentialSource).toBe('SSH_TOKEN');
  // The project overview fills the credential environment from this helper, so it has to
  // name the exact claim's variables on the reference that carries it.
  expect(repoCredentialSource(exact, discovery)?.names).toEqual(['SSH_TOKEN']);
  expect(repoCredentialSource(repo, discovery)?.names).toEqual(['GH_TOKEN']);
  const read = await dispatchForge(
    { operationId: 'canonical-read', op: 'repo.labels.list', repo },
    { discovery, env }
  );
  expect(read.response.ok).toBe(true);
  expect(read.credentialSource).toBe('GH_TOKEN');
});

test('a claim no plugin binds to the repository is refused before a plugin or credential is chosen', async () => {
  const discovery = await discoverPlugins({
    config: config(
      [metadata, { ...metadata, name: 'other', hosts: ['other.example'], remoteAliases: {} }],
      {
        'forge.example': { plugin: 'test', token_env: 'CANONICAL_TOKEN' },
        'other.example': { plugin: 'other', token_env: 'OTHER_TOKEN' },
      },
      undefined,
      { 'forge.example': 'canonical-secret', 'other.example': 'other-secret' }
    ),
    env: {},
  });
  const env = { CANONICAL_TOKEN: 'canonical-secret', OTHER_TOKEN: 'other-secret' };
  const repo = repoRefSchema.parse({
    host: 'forge.example',
    path: 'team/repo',
    claimHost: 'other.example',
  });
  const read = await dispatchForge(
    { operationId: 'unrelated-claim', op: 'repo.labels.list', repo },
    { discovery, env }
  );
  expect(read.response).toMatchObject({ ok: false, error: { kind: 'invalid_request' } });
  expect(read.plugin).toBeNull();
  expect(read.credentialSource).toBeUndefined();
  expect(repoCredentialSource(repo, discovery)).toBeUndefined();
  expect(
    await checkForgeAccess({ repo, operations: ['repo.labels.list'] }, { discovery, env })
  ).toMatchObject({ ok: false, error: { kind: 'invalid_request' } });
});

test('an audit row an older binary wrote keeps resolving through its bare host claim', async () => {
  const discovery = await discoverPlugins({
    config: config(
      [metadata],
      { 'forge.example': { plugin: 'test', token_env: 'CANONICAL_TOKEN' } },
      undefined,
      { 'forge.example': 'canonical-secret' }
    ),
    env: {},
  });
  const env = { CANONICAL_TOKEN: 'canonical-secret' };
  const written = await dispatchForge(
    {
      operationId: 'retained',
      op: 'repo.labels.list',
      repo: repoRefSchema.parse({
        host: 'forge.example:443',
        path: 'team/repo',
        claimHost: 'forge.example',
      }),
    },
    { discovery, env }
  );
  expect(written.response.ok).toBe(true);
  // What this binary persists for the same read: `claimHost` alone, with no marker.
  const writtenTarget = written.audit.target;
  if (writtenTarget === null || 'number' in writtenTarget)
    throw new Error('Expected a repository target');
  expect(writtenTarget.claimHost).toBe('forge.example');
  expect(writtenTarget.hostClaim).toBeUndefined();
  // What an older binary persisted for the same read: the marker, and no `claimHost`.
  const stored = forgeOperationAuditSchema.parse({
    ...written.audit,
    target: { host: writtenTarget.host, path: writtenTarget.path, hostClaim: true },
  });
  const target = stored.target;
  if (target === null || 'number' in target) throw new Error('Expected a repository target');
  // The schema keeps a stored reference's shape: the row still carries the marker alone.
  expect(target.claimHost).toBeUndefined();
  expect(target.hostClaim).toBe(true);
  const replayed = await dispatchForge(
    { operationId: 'replayed', op: 'repo.labels.list', repo: target },
    { discovery, env }
  );
  expect(replayed.response.ok).toBe(true);
  expect(replayed.credentialSource).toBe('CANONICAL_TOKEN');
});

test('an alias to an exact port claim cannot retain a different authorizing host claim', async () => {
  const repo = { host: 'forge.example:443', path: 'team/repo' };
  const discovery = await discoverPlugins({
    config: config(
      [
        {
          ...metadata,
          hosts: [repo.host],
          remoteAliases: { 'ssh.forge.example': repo.host },
        },
        { ...metadata, name: 'other', remoteAliases: {} },
      ],
      {
        [repo.host]: { plugin: 'test', token_env: 'PORT_TOKEN' },
        'forge.example': { plugin: 'other', token_env: 'BARE_TOKEN' },
      },
      { ...repo, hostClaim: true },
      { [repo.host]: 'canonical-secret' }
    ),
    env: {},
  });
  const resolved = await dispatchForge(
    { operationId: 'port-alias', op: 'resolve', remote: 'git@ssh.forge.example:team/repo.git' },
    { discovery, env: {} }
  );
  if (
    !resolved.response.ok ||
    resolved.response.result.op !== 'resolve' ||
    resolved.response.result.value.kind !== 'resolved'
  ) {
    throw new Error('Expected a resolved repository');
  }
  expect(resolved.response.result.value.repo).toEqual(repo);
  const read = await dispatchForge(
    { operationId: 'port-read', op: 'repo.labels.list', repo: resolved.response.result.value.repo },
    { discovery, env: { PORT_TOKEN: 'canonical-secret', BARE_TOKEN: 'other-secret' } }
  );
  expect(read.response.ok).toBe(true);
  expect(read.plugin?.name).toBe('test');
  expect(read.credentialSource).toBe('PORT_TOKEN');
});

test('remote aliases do not add credential or qualified-operation host claims', async () => {
  const discovery = await discoverPlugins({ config: config([metadata]), env: {} });
  const repo = { host: 'ssh.forge.example', path: 'team/repo' };
  expect(repoCredentialSource(repo, discovery)).toBeUndefined();
  const read = await dispatchForge(
    { operationId: 'alias-read', op: 'repo.labels.list', repo },
    {
      discovery,
      env: { CANONICAL_TOKEN: 'canonical-secret' },
    }
  );
  expect(read.response).toMatchObject({ ok: false, error: { kind: 'no_plugin_for_host' } });
  const checked = await checkForgeAccess(
    { host: repo.host, operations: ['repo.labels.list'] },
    { discovery, env: {} }
  );
  expect(checked).toMatchObject({ ok: false, error: { kind: 'no_plugin_for_host' } });
});

test('an SSH port no claim names is refused on a served host and selects no plugin', async () => {
  const discovery = await discoverPlugins({
    config: config([{ ...metadata, remoteAliases: { 'ssh.forge.example': 'forge.example' } }]),
    env: {},
  });
  expect(discovery.byHost.has('ssh.forge.example:8443')).toBe(false);
  const resolved = await dispatchForge(
    {
      operationId: 'undeclared-port',
      op: 'resolve',
      remote: 'ssh://git@ssh.forge.example:8443/team/repo.git',
    },
    { discovery, env: { CANONICAL_TOKEN: 'canonical-secret' } }
  );
  expect(resolved.response).toMatchObject({ ok: false, error: { kind: 'no_plugin_for_host' } });
  expect(resolved.plugin).toBeNull();
  const elsewhere = await dispatchForge(
    { operationId: 'unserved', op: 'resolve', remote: 'ssh://git@git.example:8443/team/repo.git' },
    { discovery, env: {} }
  );
  expect(elsewhere.response).toMatchObject({ ok: true, result: { value: { kind: 'none' } } });
  expect(
    await checkForgeAccess(
      {
        remote: 'ssh://git@ssh.forge.example:8443/team/repo.git',
        operations: ['repo.labels.list'],
      },
      { discovery, env: { CANONICAL_TOKEN: 'canonical-secret' } }
    )
  ).toMatchObject({ ok: false, error: { kind: 'no_plugin_for_host' } });
});

test.each(['forge.example', 'forge.example:22'])(
  'an SSH remote on port 22 is the repository without a port, for a plugin that answers %s',
  async answered => {
    const discovery = await discoverPlugins({
      config: config([metadata], {}, { host: answered, path: 'team/repo' }),
      env: {},
    });
    const remote = 'ssh://git@forge.example:22/team/repo.git';
    const resolved = await dispatchForge(
      { operationId: 'ssh-22', op: 'resolve', remote },
      { discovery, env: {} }
    );
    expect(resolved.response).toMatchObject({
      ok: true,
      result: { value: { repo: { host: 'forge.example', path: 'team/repo' } } },
    });
  }
);

test.each(['forge.example', 'forge.example:22'])(
  'an exact claim on port 22 keeps its own credential, for a plugin that answers %s',
  async answered => {
    const discovery = await discoverPlugins({
      config: config(
        [{ ...metadata, capabilities: ['resolve', 'repo.labels.list'] }],
        { 'forge.example:22': { plugin: 'test', token_env: 'PORT_TOKEN' } },
        { host: answered, path: 'team/repo' },
        { 'forge.example': 'canonical-secret', 'forge.example:22': 'port-secret' }
      ),
      env: {},
    });
    const env = { CANONICAL_TOKEN: 'canonical-secret', PORT_TOKEN: 'port-secret' };
    const resolved = await dispatchForge(
      { operationId: 'port-22', op: 'resolve', remote: 'ssh://git@forge.example:22/team/repo.git' },
      { discovery, env }
    );
    expect(resolved.response).toMatchObject({
      ok: true,
      result: { value: { repo: { host: 'forge.example:22', path: 'team/repo' } } },
    });
    for (const [remote, credentialSource] of [
      ['ssh://git@forge.example:22/team/repo.git', 'PORT_TOKEN'],
      ['ssh://git@forge.example/team/repo.git', 'CANONICAL_TOKEN'],
    ] as const)
      expect(
        await checkForgeAccess({ remote, operations: ['repo.labels.list'] }, { discovery, env })
      ).toMatchObject({ credentialSource });
  }
);
