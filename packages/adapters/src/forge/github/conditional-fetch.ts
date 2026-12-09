/**
 * Conditional GitHub reads. GitHub does not count a 304 answer to an authorized
 * conditional request against the primary rate limit, so a read this plugin has
 * answered before is sent with the stored ETag, and an unchanged resource costs nothing.
 *
 * Each forge operation runs in its own process, so the entries live in files under the
 * directory the host hands out. Only GitHub's 304 for an entry's own ETag releases that
 * entry's body: there is no time-based reuse.
 */

import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import type { Fetch } from './api';

/** Entries for commits nobody polls any more would otherwise grow without bound. */
const ENTRY_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
/** A prune reads the whole directory, so one store an hour runs it. */
const PRUNE_INTERVAL_MS = 60 * 60 * 1000;
const PRUNE_MARKER = '.pruned';

// Not strict: a newer binary may add keys to an entry an older one reads.
const entrySchema = z.object({ etag: z.string().min(1), body: z.string() });
type Entry = z.infer<typeof entrySchema>;

/**
 * A request's identity is everything that shapes GitHub's answer: the URL, the credential,
 * and the media type and API version asked for. The credential reaches the file name only
 * through this one-way hash, so two tokens never share an entry and no token is written.
 */
function entryPath(cacheDir: string, url: string, headers: Headers): string {
  const identity = JSON.stringify([
    url,
    headers.get('authorization'),
    headers.get('accept'),
    headers.get('x-github-api-version'),
  ]);
  return join(cacheDir, `${createHash('sha256').update(identity).digest('hex')}.json`);
}

/** The stored entry, or null when it is missing, partial or not an entry. */
async function readEntry(path: string): Promise<Entry | null> {
  try {
    const parsed = entrySchema.safeParse(JSON.parse(await readFile(path, 'utf8')));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

/**
 * Concurrent plugin processes share the directory, so a store writes a private temp file
 * and renames it over the entry: a reader sees the old entry or the new one, never a mix.
 */
async function storeEntry(cacheDir: string, path: string, entry: Entry): Promise<void> {
  await mkdir(cacheDir, { recursive: true, mode: 0o700 });
  const tempPath = `${path}.${String(process.pid)}.${randomUUID()}.tmp`;
  try {
    await writeFile(tempPath, JSON.stringify(entry), { mode: 0o600 });
    await rename(tempPath, path);
  } catch (error) {
    await rm(tempPath, { force: true });
    throw error;
  }
}

/** Remove entries and stray temp files no store has touched in a week, at most hourly. */
async function prune(cacheDir: string): Promise<void> {
  const now = Date.now();
  const marker = join(cacheDir, PRUNE_MARKER);
  const last = await stat(marker).catch(() => null);
  if (last && now - last.mtimeMs < PRUNE_INTERVAL_MS) return;
  await writeFile(marker, '');
  for (const name of await readdir(cacheDir)) {
    if (name === PRUNE_MARKER) continue;
    const path = join(cacheDir, name);
    const entry = await stat(path).catch(() => null);
    if (entry && now - entry.mtimeMs > ENTRY_MAX_AGE_MS) await rm(path, { force: true });
  }
}

/**
 * Cache upkeep never fails a read. The worst a failed store, removal or prune can do is
 * leave an entry behind, and a left entry is never served on its own: only GitHub's 304
 * to that entry's own ETag releases its body, so the cost is at most a full read.
 */
async function upkeep(work: Promise<unknown>): Promise<void> {
  await work.catch(() => undefined);
}

/**
 * Wrap `fetchImpl` so an authorized GET revalidates against its stored answer. Everything
 * else passes through untouched: writes, GraphQL (a POST), a manual-redirect read whose
 * answer is a redirect rather than a body, and an unauthenticated fetch such as a signed
 * log download.
 */
export function revalidatingFetch(fetchImpl: Fetch, cacheDir: string): Fetch {
  return async (input, init) => {
    const headers = new Headers(init?.headers);
    const method = init?.method ?? 'GET';
    if (
      typeof input !== 'string' ||
      method.toUpperCase() !== 'GET' ||
      init?.redirect === 'manual' ||
      !headers.has('authorization')
    ) {
      return fetchImpl(input, init);
    }

    const path = entryPath(cacheDir, input, headers);
    // The entry read here is the one whose ETag is sent; a 304 releases this body, never a
    // later read of the file, which another process may have replaced in the meantime.
    const entry = await readEntry(path);
    if (entry) headers.set('if-none-match', entry.etag);
    const response = await fetchImpl(input, { ...init, headers });

    if (response.status === 304 && entry) {
      // GitHub validated this body against its ETag; callers expect a success with a body.
      return new Response(entry.body, {
        status: 200,
        headers: { 'content-type': 'application/json; charset=utf-8' },
      });
    }
    if (response.status !== 200) {
      await upkeep(rm(path, { force: true }));
      return response;
    }

    const body = await response.text();
    const etag = response.headers.get('etag');
    await upkeep(
      etag
        ? storeEntry(cacheDir, path, { etag, body }).then(() => prune(cacheDir))
        : rm(path, { force: true })
    );
    // The body is already decoded, so its transfer encoding and length no longer apply.
    const answered = new Headers(response.headers);
    answered.delete('content-encoding');
    answered.delete('content-length');
    return new Response(body, {
      status: response.status,
      statusText: response.statusText,
      headers: answered,
    });
  };
}
