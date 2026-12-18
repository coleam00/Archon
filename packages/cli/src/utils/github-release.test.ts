import { describe, expect, it } from 'bun:test';
import { createHash } from 'node:crypto';
import { checksumFor, downloadVerifiedAsset, type Release } from './github-release';

const sha = (bytes: Uint8Array): string => createHash('sha256').update(bytes).digest('hex');
const text = (value: string): Uint8Array => new TextEncoder().encode(value);

describe('checksumFor', () => {
  const hash = 'a'.repeat(64);

  it('reads the entry for the asset among others', () => {
    const checksums = [
      `${'b'.repeat(64)}  archon-linux-x64`,
      `${hash}  archon-web.tar.gz`,
      `${'c'.repeat(64)}  archon-darwin-arm64`,
    ].join('\n');
    expect(checksumFor(checksums, 'archon-web.tar.gz')).toBe(hash);
  });

  it('reads the binary-mode marker and CRLF line ends sha256sum can write', () => {
    expect(checksumFor(`${hash} *archon-web.tar.gz\r\n`, 'archon-web.tar.gz')).toBe(hash);
  });

  it.each([
    ['an empty file', ''],
    ['another asset only', `${hash}  archon-linux-x64\n`],
    ['a digest that is not 64 lowercase hex', `${'A'.repeat(64)}  archon-web.tar.gz\n`],
  ])('has no entry for %s', (_, checksums) => {
    expect(() => checksumFor(checksums, 'archon-web.tar.gz')).toThrow(
      'checksums.txt has no entry for archon-web.tar.gz'
    );
  });
});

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
