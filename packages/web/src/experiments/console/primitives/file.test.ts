import { describe, test, expect } from 'bun:test';
import { isAcceptedFileType, formatBytes } from './file';

const file = (name: string, type = ''): File => new File(['x'], name, { type });

// The names and types both upload checks disagreed on; the server's test sends the same ones.
describe('isAcceptedFileType agrees with the server', () => {
  test.each([
    ['logo.svg', 'image/svg+xml', false],
    ['p.heic', 'image/heic', false],
    ['a.bmp', 'image/bmp', false],
    ['a.yaml', 'application/x-yaml', true],
    ['a.toml', 'application/toml', true],
    ['a.sh', 'application/x-sh', true],
    ['a.yaml', '', true],
    ['a.xml', '', true],
    ['a.ini', '', true],
    ['a.env', '', true],
    ['a.swift', '', true],
    ['a.php', '', true],
  ])('%s (%s) -> %p', (name, type, accepted) => {
    expect(isAcceptedFileType(file(name, type))).toBe(accepted);
  });
});

describe('isAcceptedFileType', () => {
  test('accepts by MIME — text/*, the listed image types, pdf, json', () => {
    expect(isAcceptedFileType(file('a', 'text/plain'))).toBe(true);
    expect(isAcceptedFileType(file('a', 'image/png'))).toBe(true);
    expect(isAcceptedFileType(file('a', 'application/pdf'))).toBe(true);
    expect(isAcceptedFileType(file('a', 'application/json'))).toBe(true);
  });

  test('accepts by extension when the MIME type is empty (code/config files)', () => {
    expect(isAcceptedFileType(file('main.py'))).toBe(true);
    expect(isAcceptedFileType(file('schema.sql'))).toBe(true);
    expect(isAcceptedFileType(file('Config.YAML'))).toBe(true); // case-insensitive
  });

  test('rejects an unknown extension with an empty MIME', () => {
    expect(isAcceptedFileType(file('archive.zip'))).toBe(false);
    expect(isAcceptedFileType(file('binary.exe'))).toBe(false);
  });

  test.each(['', 'application/octet-stream'])(
    'accepts an image or PDF by extension when the MIME type is %p',
    type => {
      for (const extension of ['.png', '.jpg', '.jpeg', '.gif', '.webp', '.pdf', '.PNG']) {
        expect(isAcceptedFileType(file(`a${extension}`, type))).toBe(true);
      }
    }
  );

  test('rejects an image or PDF extension under an explicit unsupported type', () => {
    expect(isAcceptedFileType(file('a.png', 'image/heic'))).toBe(false);
    expect(isAcceptedFileType(file('a.png', 'image/svg+xml'))).toBe(false);
    expect(isAcceptedFileType(file('a.pdf', 'application/zip'))).toBe(false);
  });

  test('rejects no-extension files and dotfiles with an unlisted extension', () => {
    expect(isAcceptedFileType(file('Makefile'))).toBe(false);
    expect(isAcceptedFileType(file('.gitignore'))).toBe(false);
    expect(isAcceptedFileType(file('.png'))).toBe(false);
  });
});

describe('formatBytes', () => {
  test('formats B / KB / MB', () => {
    expect(formatBytes(512)).toBe('512 B');
    expect(formatBytes(2048)).toBe('2 KB');
    expect(formatBytes(5 * 1024 * 1024)).toBe('5 MB');
  });
});
