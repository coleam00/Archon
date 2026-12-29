import { describe, it, expect } from 'bun:test';
import { checkConnectedProviders, type ProviderDeps } from './doctor-connected-providers';

describe('checkConnectedProviders', () => {
  type Row = Awaited<ReturnType<ProviderDeps['listCredentials']>>[number];
  type Status = Awaited<ReturnType<ProviderDeps['getCredentialStatus']>>;
  type Selection = Awaited<ReturnType<ProviderDeps['selectCredential']>>;

  const row = (vendor: string, name: string, kind: Row['kind']): Row => ({
    id: `${vendor}/${name}`,
    vendor,
    name,
    kind,
  });

  function depsWith(
    rows: Row[],
    statuses: Record<string, Status> = {},
    selections: Record<string, Selection> = {}
  ): { load: () => Promise<ProviderDeps>; selected: [string, null][] } {
    const selected: [string, null][] = [];
    return {
      selected,
      load: async () => ({
        listCredentials: async () => rows,
        getCredentialStatus: async id => statuses[id] ?? { state: 'usable', source: 'archon' },
        selectCredential: async (vendor, projectKey) => {
          selected.push([vendor, projectKey]);
          return selections[vendor] ?? { state: 'native' };
        },
      }),
    };
  }

  it('skips with a store hint when no credential is stored', async () => {
    const result = await checkConnectedProviders(depsWith([]).load);
    expect(result.status).toBe('skip');
    expect(result.message).toBe(
      'none stored — run: archon ai login <vendor> --name <name>  or  archon ai key set <vendor> --name <name>'
    );
    expect(result).toMatchObject({
      fixes: ['archon ai login <vendor> --name <name>', 'archon ai key set <vendor> --name <name>'],
    });
  });

  it("passes with each credential and what the install spends per vendor, asking each vendor's install selection once", async () => {
    const deps = depsWith(
      [
        row('anthropic', 'work', 'oauth'),
        row('anthropic', 'home', 'api_key'),
        row('openrouter', 'ci', 'api_key'),
      ],
      {},
      { anthropic: { state: 'named', name: 'work' } }
    );
    const result = await checkConnectedProviders(deps.load);
    expect(result.status).toBe('pass');
    expect(result.message).toBe(
      '3 stored' +
        '\n    anthropic/work (oauth): usable' +
        '\n    anthropic/home (api_key): usable' +
        '\n    openrouter/ci (api_key): usable' +
        "\n    anthropic: the install spends 'work'" +
        "\n    openrouter: the install uses the provider's own login"
    );
    expect(deps.selected).toEqual([
      ['anthropic', null],
      ['openrouter', null],
    ]);
  });

  it("fails when a vendor's runs refuse, with the selection's message", async () => {
    const message = 'No default openrouter credential is set for the install.';
    const result = await checkConnectedProviders(
      depsWith(
        [row('openrouter', 'ci', 'api_key')],
        {},
        {
          openrouter: { state: 'refused', message, fixes: ['choose one'] },
        }
      ).load
    );
    expect(result.status).toBe('fail');
    expect(result.message).toContain(`openrouter: runs refuse. ${message}`);
    expect(result).toMatchObject({
      fixes: ['choose one'],
    });
  });

  it('fails naming the credential, its evidence and the restore command when one is unusable', async () => {
    const result = await checkConnectedProviders(
      depsWith([row('anthropic', 'work', 'oauth'), row('openai', 'team', 'oauth')], {
        'openai/team': {
          state: 'unusable',
          source: 'archon',
          evidence: 'OpenAI token refresh failed (401): invalid_grant.',
        },
        'anthropic/work': { state: 'check_failed', source: 'archon', evidence: 'network down.' },
      }).load
    );
    expect(result.status).toBe('fail');
    expect(result.message).toContain(
      'openai/team (oauth): cannot be used. Store it again: archon ai login openai --name team. Cause: OpenAI token refresh failed (401): invalid_grant.'
    );
    expect(result).toMatchObject({
      fixes: ['archon ai login anthropic --name work', 'archon ai login openai --name team'],
    });
  });

  it('warns when a credential could not be verified', async () => {
    const result = await checkConnectedProviders(
      depsWith([row('openrouter', 'ci', 'api_key')], {
        'openrouter/ci': {
          state: 'check_failed',
          source: 'archon',
          evidence: 'Request timed out.',
        },
      }).load
    );
    expect(result.status).toBe('warn');
    expect(result.message).toContain(
      'openrouter/ci (api_key): could not be verified. If it persists, store it again: archon ai key set openrouter --name ci. Cause: Request timed out.'
    );
  });

  it('returns skip (not fail) when loadDeps throws', async () => {
    const result = await checkConnectedProviders(async () => {
      throw new Error('module load failed');
    });
    expect(result.status).toBe('skip');
    expect(result.message).toContain('module load failed');
  });

  it('gives the repair of an encryption key that cannot be used', async () => {
    const { getEncryptionKey } = await import('@archon/core/utils/token-crypto');
    const result = await checkConnectedProviders(async () => ({
      ...(await depsWith([row('anthropic', 'work', 'api_key')]).load()),
      getCredentialStatus: async () => {
        getEncryptionKey({ TOKEN_ENCRYPTION_KEY: 'abc' });
        throw new Error('the key was accepted');
      },
    }));
    expect(result).toMatchObject({
      status: 'skip',
      fixes: ['Generate with: openssl rand -hex 32'],
    });
  });

  it('returns skip (not fail) when reading credentials throws', async () => {
    const result = await checkConnectedProviders(async () => ({
      ...(await depsWith([row('openrouter', 'ci', 'api_key')]).load()),
      getCredentialStatus: async () => {
        throw new Error('db down');
      },
    }));
    expect(result.status).toBe('skip');
    expect(result.message).toContain('db down');
  });
});
