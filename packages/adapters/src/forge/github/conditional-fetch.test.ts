import { describe, expect, spyOn, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, readdir, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ForgeRequest } from '@archon/forge/operations';
import { trackTempRoots } from '@archon/paths/test-utils';
import { githubRequest, type Fetch } from '@archon/core/github-auth/github-client';
import { revalidatingFetch } from './conditional-fetch';
import { handleGithubOperation } from './operations';

const track = trackTempRoots();
const cacheRoot = async (): Promise<string> =>
  join(track(await mkdtemp(join(tmpdir(), 'archon-github-cache-'))), 'cache');

const API = 'https://api.github.com/repos/o/r';
const STATUSES = `${API}/commits/abc/statuses`;

/**
 * A GitHub whose ETag is a hash of the body it would send, so an answer changes exactly when
 * its body does. `outage` replaces every answer until it is unset.
 */
function etagServer(resource: (url: string) => unknown) {
  const seen: { url: string; ifNoneMatch: string | null; status: number }[] = [];
  const server = {
    seen,
    outage: undefined as (() => Response) | undefined,
    full: () => seen.filter(call => call.status !== 304).length,
    fetch: (async (input, init) => {
      const url = String(input);
      const ifNoneMatch = new Headers(init?.headers).get('if-none-match');
      const body = JSON.stringify(resource(url));
      const etag = `W/"${createHash('sha256').update(body).digest('hex')}"`;
      const response =
        server.outage?.() ??
        (ifNoneMatch === etag
          ? new Response(null, { status: 304 })
          : new Response(body, { headers: { etag } }));
      seen.push({ url, ifNoneMatch, status: response.status });
      return response;
    }) as Fetch,
  };
  return server;
}

async function entries(dir: string): Promise<string[]> {
  return (await readdir(dir)).filter(name => name.endsWith('.json'));
}

async function onlyEntry(dir: string): Promise<string> {
  const names = await entries(dir);
  expect(names).toHaveLength(1);
  return join(dir, names[0] ?? '');
}

describe('revalidatingFetch', () => {
  test('an unchanged answer is served from the entry; a changed one is returned and replaces it', async () => {
    const dir = await cacheRoot();
    let state = 'pending';
    const server = etagServer(() => ({ state }));
    // Each forge operation is its own process, so each read here gets its own wrapper.
    const read = () => githubRequest(revalidatingFetch(server.fetch, dir), 'token', STATUSES);

    expect(await read()).toEqual({ state: 'pending' });
    expect(await read()).toEqual({ state: 'pending' });
    state = 'success';
    expect(await read()).toEqual({ state: 'success' });
    expect(await read()).toEqual({ state: 'success' });
    expect(server.seen.map(call => call.status)).toEqual([200, 304, 200, 304]);
    await onlyEntry(dir);
  });

  test('two tokens never share an entry, and no file holds a token', async () => {
    const dir = await cacheRoot();
    // Answers 304 to any conditional request, so a shared entry would give one token's body
    // to the other.
    const fetch = revalidatingFetch(async (_input, init) => {
      const headers = new Headers(init?.headers);
      if (headers.has('if-none-match')) return new Response(null, { status: 304 });
      const login = headers.get('authorization') === 'Bearer token-a' ? 'a' : 'b';
      return Response.json({ login }, { headers: { etag: '"same"' } });
    }, dir);
    for (let pass = 0; pass < 2; pass++) {
      expect(await githubRequest(fetch, 'token-a', STATUSES)).toEqual({ login: 'a' });
      expect(await githubRequest(fetch, 'token-b', STATUSES)).toEqual({ login: 'b' });
    }
    for (const name of await readdir(dir))
      expect(name + (await readFile(join(dir, name), 'utf8'))).not.toMatch(/token-[ab]/);
  });

  test('an entry that is not whole is a miss', async () => {
    const dir = await cacheRoot();
    const server = etagServer(() => ({ state: 'success' }));
    const read = () => githubRequest(revalidatingFetch(server.fetch, dir), 'token', STATUSES);
    await read();
    const path = await onlyEntry(dir);
    for (const damaged of ['{"etag":"W/\\"abc', '{"etag":"x"}', '']) {
      await writeFile(path, damaged);
      expect(await read()).toEqual({ state: 'success' });
    }
    expect(server.seen.every(call => call.ifNoneMatch === null)).toBe(true);
  });

  test.each([
    [403, 'rate_limited'],
    [500, 'unavailable'],
  ])('a %i reaches the caller whole and keeps the entry', async (status, kind) => {
    const dir = await cacheRoot();
    const server = etagServer(() => ({ state: 'success' }));
    const read = () => githubRequest(revalidatingFetch(server.fetch, dir), 'token', STATUSES);
    await read();
    server.outage = () => new Response('{}', { status, headers: { 'x-ratelimit-remaining': '0' } });
    await expect(read()).rejects.toMatchObject({ detail: { kind, status } });
    server.outage = undefined;
    expect(await read()).toEqual({ state: 'success' });
    expect(server.seen.at(-1)?.status).toBe(304);
  });

  test('a 304 releases the body whose ETag was sent, not what the file holds by then', async () => {
    const dir = await cacheRoot();
    const fetch = revalidatingFetch(async (_input, init) => {
      if (!new Headers(init?.headers).has('if-none-match'))
        return Response.json({ version: 1 }, { headers: { etag: '"1"' } });
      // Another process stores a newer answer while this request is in flight.
      await writeFile(await onlyEntry(dir), JSON.stringify({ etag: '"2"', body: '{"version":2}' }));
      return new Response(null, { status: 304 });
    }, dir);
    await githubRequest(fetch, 'token', STATUSES);
    expect(await githubRequest(fetch, 'token', STATUSES)).toEqual({ version: 1 });
  });

  test('a prune removes what was not used for six hours and keeps what was', async () => {
    const dir = await cacheRoot();
    const server = etagServer(url => ({ url }));
    const read = (page: string) =>
      githubRequest(revalidatingFetch(server.fetch, dir), 'token', `${STATUSES}?page=${page}`);
    const age = async (name: string, hours: number) => {
      const at = new Date(Date.now() - hours * 60 * 60 * 1000);
      await utimes(join(dir, name), at, at);
    };
    await read('used');
    await read('unused');
    await writeFile(join(dir, 'killed-writer.tmp'), '');
    for (const name of await readdir(dir)) await age(name, 7);
    // Stored seven hours ago, but answered 304 now.
    await read('used');

    await read('new');
    expect(await entries(dir)).toHaveLength(2);
    expect(await readdir(dir)).not.toContain('killed-writer.tmp');
    await read('used');
    expect(server.seen.at(-1)?.status).toBe(304);
    await read('unused');
    expect(server.seen.at(-1)?.status).toBe(200);
  });

  test('a cache that cannot be written costs one warning per operation, never a read', async () => {
    const dir = await cacheRoot();
    // A file where the directory should be.
    await writeFile(dir, '');
    const stderr = spyOn(process.stderr, 'write').mockImplementation(() => true);
    try {
      const server = etagServer(() => ({ state: 'success' }));
      const fetch = revalidatingFetch(server.fetch, dir);
      for (let read = 0; read < 2; read++)
        expect(await githubRequest(fetch, 'token', `${STATUSES}?q=query`)).toEqual({
          state: 'success',
        });
      expect(stderr).toHaveBeenCalledTimes(1);
      expect(String(stderr.mock.calls[0]?.[0])).not.toMatch(/Bearer|query|success/);
    } finally {
      stderr.mockRestore();
    }
  });
});

describe('forge operations with a cache directory', () => {
  const repo = { host: 'github.com', path: 'o/r' };

  test('a repeat checks.state makes no full read; one changed check costs one and is seen', async () => {
    const cacheDir = await cacheRoot();
    let conclusion = 'success';
    const server = etagServer(url => {
      if (url.endsWith('/pulls/42')) return { head: { sha: 'abc' }, base: { ref: 'main' } };
      if (url.includes('/rules/branches/')) return [];
      if (url.endsWith('/branches/main')) return {};
      if (url.includes('/actions/runs')) return { total_count: 0, workflow_runs: [] };
      if (url.includes('/check-runs'))
        return { check_runs: [{ id: 1, name: 'build', status: 'completed', conclusion }] };
      if (url.includes('/statuses')) return [];
      throw new Error(`Unexpected URL: ${url}`);
    });
    const request = {
      operationId: 'checks',
      op: 'checks.state',
      ref: { repo, number: 42 },
    } satisfies ForgeRequest;
    const read = () =>
      handleGithubOperation(request, { token: 'token', fetch: server.fetch, cacheDir });

    const first = await read();
    expect(first).toMatchObject({ ok: true, result: { value: { summary: { state: 'green' } } } });
    const firstFull = server.full();
    expect(await read()).toEqual(first);
    expect(server.full()).toBe(firstFull);

    conclusion = 'failure';
    expect(await read()).toMatchObject({ result: { value: { summary: { state: 'red' } } } });
    expect(server.full()).toBe(firstFull + 1);
  });

  test('opened issues read with a later cutoff reuse the unchanged list and filter it exactly', async () => {
    const cacheDir = await cacheRoot();
    const row = (number: number, createdAt: string) => ({
      number,
      repository_url: API,
      labels: [],
      html_url: `https://github.com/o/r/issues/${String(number)}`,
      title: 'new',
      body: null,
      state: 'open',
      created_at: createdAt,
      user: null,
    });
    const server = etagServer(() => [
      row(2, '2026-11-23T12:00:00Z'),
      row(1, '2026-11-23T10:00:00Z'),
    ]);
    const numbers = async (since: string) => {
      const response = await handleGithubOperation(
        { operationId: 'opened', op: 'workitem.opened', repo, since },
        { token: 'token', fetch: server.fetch, cacheDir }
      );
      if (!response.ok || response.result.op !== 'workitem.opened') throw new Error('read failed');
      return response.result.value.items.map(item => item.ref.number);
    };
    expect(await numbers('2026-11-23T10:00:00Z')).toEqual([2, 1]);
    expect(await numbers('2026-11-23T11:00:00Z')).toEqual([2]);
    expect(server.seen.map(call => call.status)).toEqual([200, 304]);
  });

  test('the reads inside a write are full, even when an entry exists for them', async () => {
    const cacheDir = await cacheRoot();
    const server = etagServer(() => ({
      number: 1,
      repository_url: API,
      labels: [],
      html_url: 'https://github.com/o/r/issues/1',
      title: 'Title',
      body: null,
      state: 'closed',
      user: null,
    }));
    const options = { token: 'token', fetch: server.fetch, cacheDir };
    const ref = { repo, number: 1 };
    await handleGithubOperation({ operationId: 'view', op: 'workitem.view', ref }, options);
    const primed = server.seen.length;
    await handleGithubOperation(
      { operationId: 'edit', op: 'workitem.edit-body', ref, body: 'new' },
      options
    );
    const inWrite = server.seen.slice(primed);
    expect(inWrite.some(call => call.url === server.seen[0]?.url)).toBe(true);
    expect(inWrite.every(call => call.ifNoneMatch === null)).toBe(true);
  });
});
