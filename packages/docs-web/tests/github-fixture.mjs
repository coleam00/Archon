const pack = {
  schemaVersion: 1,
  kind: 'workflow-pack',
  name: 'review-kit',
  description: '<script>alert(1)</script> Review workflows',
  entrypoints: { review: 'review/review.yaml' },
};
const forge = {
  schemaVersion: 1,
  kind: 'forge',
  name: 'example-forge',
  description: 'Example forge',
  executable: 'archon-forge-example',
};
export const commit = 'a'.repeat(40);
// Search items with distinct repository signals, so order by stars or push is observable.
export const searchItems = Object.fromEntries(
  [
    ['test-author/test-pack', false, 42, '2026-11-30T12:00:00Z'],
    ['test-author/untagged-pack', false, 0, '2025-06-15T08:30:00Z'],
    ['test-author/invalid-pack', false, 7, '2026-01-01T00:00:00Z'],
    ['test-author/archived-forge', true, 3, '2024-02-01T00:00:00Z'],
  ].map(([full_name, archived, stargazers_count, pushed_at]) => [
    full_name,
    { full_name, default_branch: 'main', archived, stargazers_count, pushed_at },
  ])
);
// Not in the topic search: reachable only through an official list.
export const officialOnlyRepositories = {
  'test-author/official-pack': {
    full_name: 'test-author/official-pack',
    default_branch: 'main',
    archived: false,
    private: false,
    stargazers_count: 99,
    pushed_at: '2026-12-01T00:00:00Z',
  },
};
/** The fixture's answer as GitHub would send it: 404 for a repository it does not have. */
export function fixtureFetchResponse(url) {
  const body = fixtureResponse(url);
  return body === null ? new Response('{}', { status: 404 }) : Response.json(body);
}
export function fixtureResponse(url) {
  const { pathname, searchParams } = new URL(url);
  // A repository lookup by name: how an official plugin without the topic is found.
  const lookup = pathname.match(/^\/repos\/([^/]+\/[^/]+)$/);
  if (lookup) return officialOnlyRepositories[lookup[1].toLowerCase()] ?? null;
  if (pathname === '/search/repositories') {
    if (searchParams.get('q') !== 'topic:archon-plugin is:public fork:true')
      throw new Error('Expected topic search');
    return {
      total_count: 4,
      incomplete_results: false,
      items: [
        { ...searchItems['test-author/test-pack'], fork: true },
        searchItems['test-author/untagged-pack'],
        searchItems['test-author/invalid-pack'],
        searchItems['test-author/archived-forge'],
      ],
    };
  }
  if (pathname.endsWith('/commits/main')) return { sha: commit };
  if (pathname.includes('/git/trees/'))
    return {
      truncated: false,
      tree: [
        { path: 'archon-plugin.json', type: 'blob', mode: '100644', sha: 'root' },
        { path: 'README.md', type: 'blob', mode: '100644', sha: 'readme' },
        ...(pathname.includes('test-pack') || pathname.includes('official-pack')
          ? [
              {
                path: 'packs/second/archon-plugin.json',
                type: 'blob',
                mode: '100644',
                sha: 'nested',
              },
            ]
          : []),
      ],
    };
  if (pathname.endsWith('/tags'))
    return pathname.includes('invalid-pack') || pathname.includes('untagged-pack')
      ? []
      : [{ name: 'v1.0.0' }];
  if (pathname.includes('/git/blobs/')) {
    // untagged-pack's name sorts before its id does, so name order differs from id order.
    const manifest = pathname.includes('invalid-pack')
      ? { ...pack, schemaVersion: 99 }
      : pathname.includes('archived-forge')
        ? forge
        : pathname.includes('untagged-pack')
          ? { ...pack, name: 'automation-kit' }
          : pack;
    return {
      encoding: 'base64',
      content: Buffer.from(JSON.stringify(manifest)).toString('base64'),
    };
  }
  throw new Error(`Unexpected GitHub fixture request: ${url}`);
}
