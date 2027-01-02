import { describe, expect, it } from 'bun:test';
import { createHash } from 'node:crypto';
import {
  downloadVerifiedAsset,
  githubRelease,
  latestReleaseTag,
  type Release,
} from './github-release';

const sha = (bytes: Uint8Array): string => createHash('sha256').update(bytes).digest('hex');
const text = (value: string): Uint8Array => new TextEncoder().encode(value);

describe('downloadVerifiedAsset', () => {
  const asset = 'archon-linux-x64';
  const bytes = text('new archon');
  const release = (files: Record<string, Uint8Array>): Release => ({
    repo: 'coleam00/Archon',
    tag: 'v1.2.0',
    file: async name => files[name],
  });

  it('returns the bytes once they match checksums.txt', async () => {
    const files = { [asset]: bytes, 'checksums.txt': text(`${sha(bytes)}  ${asset}\n`) };
    expect(await downloadVerifiedAsset(release(files), asset)).toEqual(bytes);
  });

  it('refuses bytes that do not match checksums.txt', async () => {
    const files = { [asset]: bytes, 'checksums.txt': text(`${'0'.repeat(64)}  ${asset}\n`) };
    await expect(downloadVerifiedAsset(release(files), asset)).rejects.toThrow(
      `${asset} does not match checksums.txt of release v1.2.0`
    );
  });

  it('names an asset the release does not have', async () => {
    await expect(downloadVerifiedAsset(release({}), asset)).rejects.toThrow(
      `Release v1.2.0 of coleam00/Archon has no ${asset} for this platform`
    );
  });

  it('refuses a release without checksums.txt', async () => {
    await expect(downloadVerifiedAsset(release({ [asset]: bytes }), asset)).rejects.toThrow(
      'has no checksums.txt'
    );
  });
});

describe('githubRelease', () => {
  /** Downloads a file sent as `chunks` bytes, one every `gapMs`, after which nothing more comes. */
  async function download(
    { chunks, gapMs, ends }: { chunks: number; gapMs: number; ends: boolean },
    stallMs: number
  ): Promise<number | undefined> {
    const server = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch: () =>
        new Response(
          new ReadableStream({
            async start(controller) {
              for (let sent = 0; sent < chunks; sent++) {
                controller.enqueue(text('x'));
                await Bun.sleep(gapMs);
              }
              if (ends) controller.close();
            },
          })
        ),
    });
    try {
      const release = githubRelease('o/r', 'v1', server.url.origin, stallMs);
      return (await release.file('asset'))?.length;
    } finally {
      await server.stop(true);
    }
  }

  it('gives up on a download that stops arriving', async () => {
    await expect(download({ chunks: 1, gapMs: 0, ends: false }, 100)).rejects.toThrow(
      '/o/r/releases/download/v1/asset'
    );
  });

  it('names the file when the connection is refused', async () => {
    const server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response() });
    const { origin } = server.url;
    await server.stop(true);
    await expect(githubRelease('o/r', 'v1', origin).file('asset')).rejects.toThrow(
      `${origin}/o/r/releases/download/v1/asset: `
    );
  });

  it('does not cut off a slow download that still moves', async () => {
    expect(await download({ chunks: 8, gapMs: 100, ends: true }, 500)).toBe(8);
  });
});

describe('latestReleaseTag', () => {
  it.each([
    ['/o/r/releases/tag/v1.0.0', 'v1.0.0'],
    // A monorepo's tag. GitHub redirects with the slash as it is.
    ['/o/r/releases/tag/tool/v1.0.0', 'has the tag tool/v1.0.0, which Archon cannot install from'],
    // A repository with no release.
    ['/o/r/releases', 'Could not find the latest release of o/r'],
  ])('GitHub redirects to %s: %s', async (location, expected) => {
    const server = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch: () => new Response(null, { status: 302, headers: { location } }),
    });
    try {
      const answer = await latestReleaseTag('o/r', server.url.origin).catch(
        (error: Error) => error.message
      );
      expect(answer).toContain(expected);
    } finally {
      await server.stop(true);
    }
  });
});
