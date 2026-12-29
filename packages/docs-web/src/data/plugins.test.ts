import { expect, test } from 'bun:test';
import { discoverPlugins, withInstalls } from './plugins';
import {
  commit,
  fixtureFetchResponse,
  fixtureResponse,
  officialOnlyRepositories,
  searchItems,
} from '../../tests/github-fixture.mjs';

function fixture() {
  const requests: string[] = [];
  const messages: string[] = [];
  return {
    requests,
    messages,
    options: {
      token: 'fixture-token',
      fetch: async (url: string, init?: RequestInit) => {
        requests.push(url);
        // A release file is not asked of the API, so the token does not go with it.
        expect(new Headers(init?.headers).get('Authorization')).toBe(
          url.startsWith('https://api.github.com/') ? 'Bearer fixture-token' : null
        );
        return fixtureFetchResponse(url);
      },
      log: (message: string) => {
        messages.push(message);
      },
    },
  };
}

test('topic search includes tagged forks and lists root and nested plugins at a frozen commit', async () => {
  const { options, requests, messages } = fixture();
  const plugins = await discoverPlugins(options);
  // Ordered by manifest name, then id for the two review-kit plugins.
  expect(plugins.map(plugin => plugin.id)).toEqual([
    'test-author/untagged-pack',
    'test-author/archived-forge',
    'test-author/test-pack',
    'test-author/test-pack/packs/second',
  ]);
  expect(plugins[1]).toMatchObject({
    archived: true,
    stars: 3,
    pushedAt: '2024-02-01T00:00:00Z',
    latestTag: 'v1.0.0',
    manifest: { kind: 'forge' },
    published: { problems: [], platforms: ['linux-x64'] },
  });
  expect(plugins.find(plugin => plugin.id === 'test-author/untagged-pack')).toMatchObject({
    latestTag: null,
    manifest: { kind: 'workflow-pack' },
    installCommand: 'archon plugin add test-author/untagged-pack',
  });
  expect(plugins[3]).toMatchObject({
    commit,
    installCommand: 'archon plugin add test-author/test-pack/packs/second',
    sourceUrl: `https://github.com/test-author/test-pack/tree/${commit}/packs/second`,
  });
  // Plugins in one repository carry that repository's signals.
  for (const plugin of plugins.slice(2))
    expect(plugin).toMatchObject({ stars: 42, pushedAt: '2026-11-30T12:00:00Z' });
  expect(requests.some(url => url.includes('git/trees/' + commit))).toBe(true);
  expect(
    messages.some(
      message =>
        message.includes('invalid-pack/archon-plugin.json') && message.includes('schemaVersion')
    )
  ).toBe(true);
});

test('denylist excludes repositories before reading their manifests, ignoring case', async () => {
  const { options, requests, messages } = fixture();
  const plugins = await discoverPlugins({
    ...options,
    deniedRepositories: ['TEST-AUTHOR/TEST-PACK'],
  });
  expect(plugins.map(plugin => plugin.id)).toEqual([
    'test-author/untagged-pack',
    'test-author/archived-forge',
  ]);
  expect(requests.some(url => url.includes('/repos/test-author/test-pack/'))).toBe(false);
  expect(messages).toContain('[plugins] Skipping test-author/test-pack: denylisted repository');
});

test('an empty repository is skipped, and a 409 elsewhere still fails the build', async () => {
  const { options, messages } = fixture();
  const plugins = await discoverPlugins({
    ...options,
    fetch: async (url, init) =>
      url.includes('/repos/test-author/test-pack/commits/')
        ? Response.json({ message: 'Git Repository is empty.' }, { status: 409 })
        : options.fetch(url, init),
  });
  expect(plugins.map(plugin => plugin.id)).toEqual([
    'test-author/untagged-pack',
    'test-author/archived-forge',
  ]);
  expect(messages).toContain('[plugins] Skipping test-author/test-pack: empty repository');

  await expect(
    discoverPlugins({
      ...options,
      fetch: async (url, init) =>
        url.includes('/git/trees/') ? new Response('', { status: 409 }) : options.fetch(url, init),
    })
  ).rejects.toThrow('HTTP 409');
});

test('malformed JSON is skipped with a reason', async () => {
  const messages: string[] = [];
  const plugins = await discoverPlugins({
    fetch: async url =>
      Response.json(
        url.includes('/git/blobs/')
          ? { encoding: 'base64', content: Buffer.from('{').toString('base64') }
          : fixtureResponse(url)
      ),
    log: message => {
      messages.push(message);
    },
  });
  expect(plugins).toEqual([]);
  expect(messages.length).toBe(5);
  expect(messages.every(message => message.includes('invalid manifest'))).toBe(true);
});

for (const condition of ['incomplete search', 'search limit', 'truncated tree', 'HTTP failure']) {
  test(`${condition} fails the build instead of publishing partial results`, async () => {
    await expect(
      discoverPlugins({
        fetch: async url => {
          if (condition === 'HTTP failure') return new Response('', { status: 403 });
          if (url.includes('/search/')) {
            if (condition === 'incomplete search')
              return Response.json({ total_count: 1, incomplete_results: true, items: [] });
            if (condition === 'search limit')
              return Response.json({ total_count: 1001, incomplete_results: false, items: [] });
          }
          if (condition === 'truncated tree' && url.includes('/git/trees/'))
            return Response.json({ truncated: true, tree: [] });
          return Response.json(fixtureResponse(url));
        },
      })
    ).rejects.toThrow();
  });
}

test('a refused request without a token names GITHUB_TOKEN', async () => {
  for (const status of [403, 429]) {
    await expect(
      discoverPlugins({ token: '', fetch: async () => new Response('', { status }) })
    ).rejects.toThrow(`HTTP ${status}. GITHUB_TOKEN is not set`);
  }
});

test('a refused request with a token reports only the status', async () => {
  const error = await discoverPlugins({
    token: 'fixture-token',
    fetch: async () => new Response('', { status: 403 }),
  }).catch((caught: unknown) => caught);
  expect(error).toBeInstanceOf(Error);
  expect((error as Error).message).toMatch(/HTTP 403$/);
});

for (const [field, value] of [
  ['stargazers_count', undefined],
  ['stargazers_count', null],
  ['pushed_at', undefined],
  ['pushed_at', null],
  ['stargazers_count', -1],
  ['pushed_at', 'yesterday'],
] as const) {
  test(`a search item with ${field} ${value === undefined ? 'missing' : JSON.stringify(value)} fails the build`, async () => {
    await expect(
      discoverPlugins({
        log: () => {},
        fetch: async url => {
          if (!url.includes('/search/')) return Response.json(fixtureResponse(url));
          const { [field]: _, ...item } = searchItems['test-author/test-pack'];
          const items = [value === undefined ? item : { ...item, [field]: value }];
          return Response.json({ total_count: 1, incomplete_results: false, items });
        },
      })
    ).rejects.toThrow(field);
  });
}

test('search paginates beyond the first hundred repositories', async () => {
  const denied = Array.from({ length: 100 }, (_, i) => `publisher/repo-${i}`);
  const requests: string[] = [];
  const plugins = await discoverPlugins({
    deniedRepositories: denied,
    log: () => {},
    fetch: async url => {
      requests.push(url);
      if (url.includes('/search/')) {
        const items = url.endsWith('page=1')
          ? denied.map(full_name => ({ ...searchItems['test-author/test-pack'], full_name }))
          : [searchItems['test-author/test-pack']];
        return Response.json({ total_count: 101, incomplete_results: false, items });
      }
      return Response.json(fixtureResponse(url));
    },
  });
  expect(plugins.map(plugin => plugin.id)).toEqual([
    'test-author/test-pack',
    'test-author/test-pack/packs/second',
  ]);
  expect(requests.filter(url => url.includes('/search/')).length).toBe(2);
});

test('symlink manifests and paths unsupported by the installer are skipped', async () => {
  const messages: string[] = [];
  const plugins = await discoverPlugins({
    fetch: async url => {
      if (url.includes('/git/trees/'))
        return Response.json({
          truncated: false,
          tree: [
            { path: 'archon-plugin.json', type: 'blob', mode: '120000', sha: 'symlink' },
            {
              path: 'bad path/archon-plugin.json',
              type: 'blob',
              mode: '100644',
              sha: 'unsupported',
            },
          ],
        });
      if (url.includes('/git/blobs/')) throw new Error('Must not read these manifests');
      return Response.json(fixtureResponse(url));
    },
    log: message => {
      messages.push(message);
    },
  });
  expect(plugins).toEqual([]);
  expect(messages.length).toBe(8);
  expect(
    messages.every(message => message.includes('unsupported install path or non-regular manifest'))
  ).toBe(true);
});

test('catalog accepts a chat manifest and supplies its install command', async () => {
  const plugins = await discoverPlugins({
    fetch: async url => {
      if (url.includes('archived-forge/git/blobs/')) {
        return Response.json({
          encoding: 'base64',
          content: Buffer.from(JSON.stringify({
            schemaVersion: 1, kind: 'chat', name: 'example-chat', description: 'Example chat',
            executable: 'archon-chat-example',
          })).toString('base64'),
        });
      }
      return fixtureFetchResponse(url);
    },
    log: () => {},
  });
  expect(plugins.find(plugin => plugin.id === 'test-author/archived-forge')).toMatchObject({
    manifest: {kind: 'chat', executable: 'archon-chat-example'},
    installCommand: 'archon plugin add test-author/archived-forge',
  });
});

test('official plugins are marked, and listed from a repository without the topic', async () => {
  const { options, messages } = fixture();
  const plugins = await discoverPlugins({
    ...options,
    officialPlugins: [
      'Test-Author/Test-Pack/packs/second',
      'test-author/official-pack/packs/second',
      'test-author/gone',
    ],
  });
  expect(plugins.filter(plugin => plugin.official).map(plugin => plugin.id)).toEqual([
    'test-author/official-pack/packs/second',
    'test-author/test-pack/packs/second',
  ]);
  // The untagged repository did not ask to be listed: its other plugin stays out.
  expect(plugins.map(plugin => plugin.id)).not.toContain('test-author/official-pack');
  expect(plugins.find(plugin => plugin.id === 'test-author/official-pack/packs/second')).toMatchObject({
    stars: 99,
    installCommand: 'archon plugin add test-author/official-pack/packs/second',
  });
  expect(plugins.find(plugin => plugin.id === 'test-author/test-pack')?.official).toBe(false);
  expect(messages).toContain(
    '[plugins] Official plugin test-author/gone is not listed: no public repository holds a valid manifest at that id'
  );
});

test('a failed read of a release file fails the build, and is not the plugin\'s fault', async () => {
  const { options } = fixture();
  await expect(
    discoverPlugins({
      ...options,
      fetch: async (url, init) =>
        url.startsWith('https://raw.githubusercontent.com/')
          ? new Response('', { status: 503 })
          : options.fetch(url, init),
    })
  ).rejects.toThrow('HTTP 503');
});

for (const [missing, reason] of [
  ['https://raw.githubusercontent.com/', 'has no archon-plugin.json'],
  ['https://github.com/', 'has no checksums.txt'],
] as const) {
  test(`a 404 below ${missing} marks the plugin: ${reason}`, async () => {
    const { options } = fixture();
    const plugins = await discoverPlugins({
      ...options,
      fetch: async (url, init) =>
        url.startsWith(missing) ? new Response('', { status: 404 }) : options.fetch(url, init),
    });
    const forge = plugins.find(plugin => plugin.manifest.kind === 'forge');
    expect(forge?.published.problems.join()).toContain(reason);
  });
}

test('a repository without a release lists its plugin as not installable', async () => {
  const { options } = fixture();
  const plugins = await discoverPlugins({
    ...options,
    fetch: async (url, init) =>
      url.endsWith('/releases/latest')
        ? new Response('{}', { status: 404 })
        : options.fetch(url, init),
  });
  const forge = plugins.find(plugin => plugin.manifest.kind === 'forge');
  expect(forge?.published.problems).toEqual(['test-author/archived-forge has no release']);
});

test('a README is the one in the plugin folder, not in a folder that differs by case', async () => {
  const { options } = fixture();
  const file = (path: string) => ({ path, type: 'blob', mode: '100644', sha: 'root' });
  const plugins = await discoverPlugins({
    ...options,
    fetch: async (url, init) =>
      url.includes('/git/trees/')
        ? Response.json({
            truncated: false,
            tree: [file('Tool/README.md'), file('tool/archon-plugin.json'), file('tool/readme.md')],
          })
        : options.fetch(url, init),
  });
  expect(plugins.length).toBeGreaterThan(0);
  for (const plugin of plugins) expect(plugin.readmeUrl).toEndWith('/tool/readme.md');
});

test('an official id matches its folder by exact case', async () => {
  const { options } = fixture();
  const plugins = await discoverPlugins({
    ...options,
    officialPlugins: ['test-author/test-pack/packs/Second', 'Test-Author/Official-Pack/packs/Second'],
  });
  expect(plugins.filter(plugin => plugin.official)).toEqual([]);
  expect(plugins.some(plugin => plugin.id.startsWith('test-author/official-pack'))).toBe(false);
});

for (const [condition, answer] of [
  ['private', () => Response.json({ ...officialOnlyRepositories['test-author/official-pack'], private: true })],
  ['renamed', () => new Response('{}', { status: 301 })],
] as const) {
  test(`an official plugin in a ${condition} repository is left out and the build goes on`, async () => {
    const { options, messages } = fixture();
    const plugins = await discoverPlugins({
      ...options,
      officialPlugins: ['test-author/official-pack'],
      fetch: async (url, init) => {
        if (!url.endsWith('/repos/test-author/official-pack')) return options.fetch(url, init);
        // With 'error', fetch itself rejects on the redirect GitHub sends for a rename.
        expect(init?.redirect).toBe('manual');
        return answer();
      },
    });
    expect(plugins).toHaveLength(4);
    expect(plugins.some(plugin => plugin.official)).toBe(false);
    expect(messages.some(message => message.includes('test-author/official-pack is not listed'))).toBe(true);
  });
}

test('installs add up over owner and repository case, but not over folder case', async () => {
  const plugins = withInstalls(await discoverPlugins(fixture().options), [
    ['Test-Author/Test-Pack', 2],
    ['test-author/test-pack', 3],
    ['test-author/test-pack/packs/Second', 7],
  ]);
  const installs = Object.fromEntries(plugins.map(plugin => [plugin.id, plugin.installs]));
  expect(installs['test-author/test-pack']).toBe(5);
  expect(installs['test-author/test-pack/packs/second']).toBeUndefined();
});
