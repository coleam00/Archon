import { describe, expect, it } from 'bun:test';
import { checksumFor, isOlderRelease } from './release';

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

describe('isOlderRelease', () => {
  it.each([
    ['v0.12.1', 'v0.21.2', true],
    ['v0.21.0-rc.1', 'v0.21.0', true],
    ['v0.21.2', 'v0.21.2', false],
    ['v0.100.0', 'v0.21.2', false],
    ['nightly', 'v0.21.2', false],
    ['v0', 'v0.21.2', false],
    ['v0.12.1', 'nightly', false],
  ])('%s against %s: %p', (tag, than, older) => {
    expect(isOlderRelease(tag, than)).toBe(older);
  });
});
