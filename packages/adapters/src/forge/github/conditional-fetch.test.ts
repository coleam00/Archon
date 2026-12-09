import { describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, readdir, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ForgeRequest } from '@archon/forge/operations';
import { trackTempRoots } from '@archon/paths/test-utils';
import { githubRequest, githubSend, type Fetch } from './api';
import { revalidatingFetch } from './conditional-fetch';
import { handleGithubOperation } from './operations';

const track = trackTempRoots();
const cacheRoot = async (): Promise<string> =>
  join(track(await mkdtemp(join(tmpdir(), 'archon-github-cache-'))), 'cache');

const URL_A = 'https://api.github.com/repos/o/r/commits/abc/statuses';

interface Seen {
  url: string;
  method: string;
  ifNoneMatch: string | null;
  status: number;
}

/**
 * A GitHub stand-in whose ETag is a hash of the body it would send, so a resource changes
 * exactly when its body does. It answers 304 to a matching `If-None-Match`, as GitHub does.
 */
function etagServer(resource: (url: string) => unknown): { fetch: Fetch; seen: Seen[] } {
  const seen: Seen[] = [];
  const fetch: Fetch = async (input, init) => {
    const url = String(input);
    const headers = new Headers(init?.headers);
    const body = JSON.stringify(resource(url));
    const etag = `W/"${createHash('sha256').update(body).digest('hex')}"`;
    const ifNoneMatch = headers.get('if-none-match');
    const status = ifNoneMatch === etag ? 304 : 200;
    seen.push({ url, method: init?.method ?? 'GET', ifNoneMatch, status });
    return status === 304
      ? new Response(null, { status, headers: { etag } })
      : new Response(body, { status, headers: { etag, 'content-type': 'application/json' } });
  };
  return { fetch, seen };
}

async function cacheFiles(dir: string): Promise<string[]> {
  return (await readdir(dir).catch(() => [])).filter(name => name.endsWith('.json'));
}

describe('revalidatingFetch', () => {
  test('a repeat read sends the stored ETag and a 304 serves the stored body', async () => {
    const dir = await cacheRoot();
    const server = etagServer(() => [{ id: 1, state: 'success' }]);
    const fetch = revalidatingFetch(server.fetch, dir);

    expect(await githubRequest(fetch, 'token-a', URL_A)).toEqual([{ id: 1, state: 'success' }]);
    expect(await githubRequest(fetch, 'token-a', URL_A)).toEqual([{ id: 1, state: 'success' }]);
    expect(server.seen.map(call => call.status)).toEqual([200, 304]);
    expect(server.seen[0].ifNoneMatch).toBeNull();
    expect(server.seen[1].ifNoneMatch).toStartWith('W/"');
  });

  test('a changed resource returns the new body and replaces the entry', async () => {
    const dir = await cacheRoot();
    let state = 'pending';
    const server = etagServer(() => ({ state }));
    const fetch = revalidatingFetch(server.fetch, dir);

    expect(await githubRequest(fetch, 'token-a', URL_A)).toEqual({ state: 'pending' });
    state = 'success';
    expect(await githubRequest(fetch, 'token-a', URL_A)).toEqual({ state: 'success' });
    expect(await githubRequest(fetch, 'token-a', URL_A)).toEqual({ state: 'success' });
    expect(server.seen.map(call => call.status)).toEqual([200, 200, 304]);
    expect(server.seen[2].ifNoneMatch).not.toBe(server.seen[1].ifNoneMatch);
    expect(await cacheFiles(dir)).toHaveLength(1);
  });

  test.each([404, 500])('a %i answer removes the entry', async status => {
    const dir = await cacheRoot();
    const server = etagServer(() => ({ state: 'success' }));
    let fail = false;
    const fetch = revalidatingFetch(
      async (input, init) => (fail ? new Response('{}', { status }) : server.fetch(input, init)),
      dir
    );
    await githubRequest(fetch, 'token-a', URL_A);
    fail = true;
    await expect(githubRequest(fetch, 'token-a', URL_A)).rejects.toThrow();
    fail = false;
    await githubRequest(fetch, 'token-a', URL_A);
    expect(server.seen.map(call => call.ifNoneMatch)).toEqual([null, null]);
    expect(await cacheFiles(dir)).toHaveLength(1);
  });

  test('two tokens reading one URL never see each other’s body', async () => {
    const dir = await cacheRoot();
    const seen: (string | null)[] = [];
    // Answers 304 to any conditional request, so a shared entry would leak A's body to B.
    const fetch = revalidatingFetch(async (_input, init) => {
      const headers = new Headers(init?.headers);
      seen.push(headers.get('if-none-match'));
      if (headers.get('if-none-match')) return new Response(null, { status: 304 });
      const who = headers.get('authorization');
      return Response.json({ who }, { headers: { etag: `"${String(who)}"` } });
    }, dir);

    expect(await githubRequest(fetch, 'token-a', URL_A)).toEqual({ who: 'Bearer token-a' });
    expect(await githubRequest(fetch, 'token-b', URL_A)).toEqual({ who: 'Bearer token-b' });
    expect(await githubRequest(fetch, 'token-b', URL_A)).toEqual({ who: 'Bearer token-b' });
    expect(seen).toEqual([null, null, '"Bearer token-b"']);
  });

  test('a corrupt or partial entry is a miss', async () => {
    const dir = await cacheRoot();
    const server = etagServer(() => ({ state: 'success' }));
    const fetch = revalidatingFetch(server.fetch, dir);
    await githubRequest(fetch, 'token-a', URL_A);
    const [name] = await cacheFiles(dir);
    for (const garbage of ['{"etag":"W/\\"abc', 'not json', '{"etag":""}', '']) {
      await writeFile(join(dir, name), garbage);
      expect(await githubRequest(fetch, 'token-a', URL_A)).toEqual({ state: 'success' });
    }
    expect(server.seen.every(call => call.ifNoneMatch === null)).toBe(true);
  });

  test('writes, GraphQL and manual-redirect reads pass through untouched', async () => {
    const dir = await cacheRoot();
    const server = etagServer(() => ({ ok: true }));
    const fetch = revalidatingFetch(server.fetch, dir);
    for (let repeat = 0; repeat < 2; repeat++) {
      await githubSend(fetch, 'token-a', URL_A, { method: 'POST', body: '{}' });
      await githubSend(fetch, 'token-a', 'https://api.github.com/graphql', {
        method: 'POST',
        body: '{"query":"{}"}',
      });
      await githubSend(fetch, 'token-a', URL_A, { redirect: 'manual' });
      await fetch('https://signed.example/log');
    }
    expect(server.seen.every(call => call.ifNoneMatch === null && call.status === 200)).toBe(true);
    expect(await readdir(dir).catch(() => [])).toEqual([]);
  });

  test('no cache file holds the token', async () => {
    const dir = await cacheRoot();
    const token = 'ghp_secretvalue123';
    const server = etagServer(url => ({ url }));
    const fetch = revalidatingFetch(server.fetch, dir);
    await githubRequest(fetch, token, URL_A);
    await githubRequest(fetch, token, `${URL_A}?page=2`);
    for (const name of await readdir(dir)) {
      expect(name).not.toContain(token);
      expect(await readFile(join(dir, name), 'utf8')).not.toContain(token);
    }
  });

  test('concurrent readers and writers only serve the body matching the ETag they sent', async () => {
    const dir = await cacheRoot();
    let version = 0;
    // Each request flips the resource, so stores and 304s interleave on one entry. Each
    // reader gets its own wrapper over the shared directory, so it knows what GitHub answered.
    const readOnce = async (): Promise<void> => {
      let answered: number | undefined;
      const fetch = revalidatingFetch(async (_input, init) => {
        const current = version++ % 2;
        answered = current;
        const etag = `"v${String(current)}"`;
        if (new Headers(init?.headers).get('if-none-match') === etag)
          return new Response(null, { status: 304 });
        await Bun.sleep(Math.random() * 3);
        const body = JSON.stringify({ version: current, padding: 'x'.repeat(256 * 1024) });
        return new Response(body, { status: 200, headers: { etag } });
      }, dir);
      const result = await githubRequest(fetch, 'token-a', URL_A);
      expect(result).toMatchObject({ version: answered });
    };
    await Promise.all(Array.from({ length: 50 }, readOnce));
    expect(version).toBe(50);
    // The entry left behind is whole, and no temp file is left over.
    const names = await readdir(dir);
    expect(names.filter(name => name.endsWith('.tmp'))).toEqual([]);
    const [name] = await cacheFiles(dir);
    const entry = JSON.parse(await readFile(join(dir, name), 'utf8')) as {
      etag: string;
      body: string;
    };
    expect(JSON.parse(entry.body)).toMatchObject({ version: Number(entry.etag[2]) });
  });

  test('a 304 serves the body stored with the ETag that was sent, even if the file changed since', async () => {
    const dir = await cacheRoot();
    let swap: (() => Promise<void>) | undefined;
    const fetch = revalidatingFetch(async (_input, init) => {
      const sent = new Headers(init?.headers).get('if-none-match');
      if (!sent) return Response.json({ version: 1 }, { headers: { etag: '"v1"' } });
      // Another process replaces the entry while this request is in flight.
      await swap?.();
      return new Response(null, { status: 304 });
    }, dir);
    await githubRequest(fetch, 'token-a', URL_A);
    const [name] = await cacheFiles(dir);
    swap = () =>
      writeFile(join(dir, name), JSON.stringify({ etag: '"v2"', body: '{"version":2}' }));
    expect(await githubRequest(fetch, 'token-a', URL_A)).toEqual({ version: 1 });
  });

  test('a stale prune marker removes week-old entries, a fresh one leaves them', async () => {
    const dir = await cacheRoot();
    const server = etagServer(url => ({ url }));
    const fetch = revalidatingFetch(server.fetch, dir);
    await githubRequest(fetch, 'token-a', URL_A);
    const [old] = await cacheFiles(dir);
    const eightDaysAgo = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000);
    await utimes(join(dir, old), eightDaysAgo, eightDaysAgo);

    // The first store wrote a fresh marker, so a second store does not prune.
    await githubRequest(fetch, 'token-a', `${URL_A}?page=2`);
    expect(await cacheFiles(dir)).toContain(old);

    const twoHoursAgo = new Date(Date.now() - 2 * 60 * 60 * 1000);
    await utimes(join(dir, '.pruned'), twoHoursAgo, twoHoursAgo);
    await githubRequest(fetch, 'token-a', `${URL_A}?page=3`);
    expect(await cacheFiles(dir)).not.toContain(old);
    expect(await cacheFiles(dir)).toHaveLength(2);
  });
});

describe('checks.state through the cache', () => {
  const request = {
    operationId: 'checks',
    op: 'checks.state',
    ref: { repo: { host: 'github.com', path: 'archon/test' }, number: 42 },
  } satisfies ForgeRequest;

  function resources(checkState: () => string) {
    return (url: string): unknown => {
      if (url.endsWith('/pulls/42')) return { head: { sha: 'abc123' }, base: { ref: 'main' } };
      if (url.includes('/rules/branches/')) return [];
      if (url.endsWith('/branches/main')) return {};
      if (url.includes('/actions/runs')) return { total_count: 0, workflow_runs: [] };
      if (url.includes('/check-runs'))
        return {
          check_runs: [{ id: 1, name: 'build', status: 'completed', conclusion: checkState() }],
        };
      if (url.includes('/statuses')) return [];
      throw new Error(`Unexpected URL: ${url}`);
    };
  }

  test('a repeat read of unchanged checks makes no full reads, and a change costs one', async () => {
    const cacheDir = await cacheRoot();
    let conclusion = 'success';
    const server = etagServer(resources(() => conclusion));
    const read = () =>
      handleGithubOperation(request, { token: 'token-a', fetch: server.fetch, cacheDir });
    const full = () => server.seen.filter(call => call.status !== 304).length;

    const first = await read();
    expect(first.ok).toBe(true);
    const firstFull = full();
    expect(firstFull).toBeGreaterThanOrEqual(5);

    expect(await read()).toEqual(first);
    expect(full()).toBe(firstFull);

    conclusion = 'failure';
    const changed = await read();
    expect(changed).not.toEqual(first);
    expect(full()).toBe(firstFull + 1);
  });
});
