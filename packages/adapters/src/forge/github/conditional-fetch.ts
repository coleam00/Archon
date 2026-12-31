/**
 * Conditional GitHub reads. GitHub does not count a 304 answer to an authorized conditional
 * request against the primary rate limit, so a read answered before is sent with the ETag of
 * that answer, and an unchanged one costs nothing.
 *
 * Each forge operation runs in a process of its own, so answers are kept in files. Only
 * GitHub's 304 to an answer's own ETag releases its body; nothing is served by age.
 */
import { createHash } from 'node:crypto';
import { mkdir, readFile, readdir, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import { replaceFileAsync } from '@archon/paths/replace-file';
import type { Fetch } from '@archon/core/github-auth/github-client';

/**
 * Entries unused for this long are removed. Commits stop being polled and GitHub App tokens
 * rotate hourly, and either strands the entries it used.
 */
const UNUSED_ENTRY_MS = 6 * 60 * 60 * 1000;
/** A prune reads the whole directory, so at most one store an hour runs it. */
const PRUNE_INTERVAL_MS = 60 * 60 * 1000;
const PRUNE_MARKER = '.pruned';

// Not strict: a newer plugin may add keys to an entry an older one reads.
const entrySchema = z.object({ etag: z.string().min(1), body: z.string() });
type Entry = z.infer<typeof entrySchema>;

/**
 * An answer's identity is everything that shapes it: the URL, the credential, the media type
 * and the API version, as sent. The credential reaches the disk only through this hash.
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

/** The stored entry, or null when it is missing or not a whole entry: the read is then full. */
async function readEntry(path: string): Promise<Entry | null> {
  try {
    return entrySchema.parse(JSON.parse(await readFile(path, 'utf8')));
  } catch {
    return null;
  }
}

async function storeEntry(cacheDir: string, path: string, entry: Entry): Promise<void> {
  await mkdir(cacheDir, { recursive: true, mode: 0o700 });
  await replaceFileAsync(path, JSON.stringify(entry), { permissions: 'owner-only' });
  await prune(cacheDir);
}

/** An entry's mtime is its last use: a store writes the file and a 304 touches it. */
async function touch(path: string): Promise<void> {
  const now = new Date();
  await utimes(path, now, now);
}

/** Remove what was not used within `UNUSED_ENTRY_MS`, temp files of killed writers included. */
async function prune(cacheDir: string): Promise<void> {
  const now = Date.now();
  const marker = join(cacheDir, PRUNE_MARKER);
  const last = await stat(marker).catch(() => null);
  if (last && now - last.mtimeMs < PRUNE_INTERVAL_MS) return;
  await writeFile(marker, '');
  for (const name of await readdir(cacheDir)) {
    const path = join(cacheDir, name);
    // Another process may have removed it since the listing.
    const file = await stat(path).catch(() => null);
    if (file && now - file.mtimeMs > UNUSED_ENTRY_MS) await rm(path, { force: true });
  }
}

/** `fetchImpl` with each GET revalidated against its stored answer; callers never see a 304. */
export function revalidatingFetch(fetchImpl: Fetch, cacheDir: string): Fetch {
  let reported = false;
  /**
   * A failed store, touch or prune never fails the read, which already has GitHub's answer.
   * That is safe because an entry left behind is only released by GitHub's 304 to its own
   * ETag, so the cost is a full read later. The host prints this line on its own stderr, which
   * an installed wake job discards; one line speaks for every read of the operation. File
   * errors name only hashed paths.
   */
  const upkeep = async (work: Promise<void>): Promise<void> => {
    try {
      await work;
    } catch (error) {
      if (reported) return;
      reported = true;
      const reason = error instanceof Error ? error.message : String(error);
      process.stderr.write(`GitHub read cache not updated, so reads cost quota: ${reason}\n`);
    }
  };
  return async (input, init) => {
    if (typeof input !== 'string' || (init?.method ?? 'GET') !== 'GET')
      return fetchImpl(input, init);
    const headers = new Headers(init?.headers);
    const path = entryPath(cacheDir, input, headers);
    const entry = await readEntry(path);
    if (entry) headers.set('if-none-match', entry.etag);
    const response = await fetchImpl(input, { ...init, headers });

    if (response.status === 304 && entry) {
      await upkeep(touch(path));
      // The body read with the ETag that was sent. The file may hold another answer by now.
      return new Response(entry.body, { headers: { 'content-type': 'application/json' } });
    }
    // An error keeps the entry: a rate limit must not empty the cache when quota is short.
    if (response.status !== 200) return response;

    const body = await response.text();
    const etag = response.headers.get('etag');
    if (etag) await upkeep(storeEntry(cacheDir, path, { etag, body }));
    // `body` is decoded, so the encoding and length GitHub sent no longer describe it.
    const answered = new Headers(response.headers);
    answered.delete('content-encoding');
    answered.delete('content-length');
    return new Response(body, { headers: answered });
  };
}
