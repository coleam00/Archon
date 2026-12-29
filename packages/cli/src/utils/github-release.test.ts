import { describe, expect, it } from 'bun:test';
import { createHash } from 'node:crypto';
import { downloadVerifiedAsset, latestReleaseTag, type Release } from './github-release';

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
