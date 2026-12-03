import { expect, test } from 'bun:test';
import { readBasePath } from './base-path';

function docWith(html: string): Pick<Document, 'querySelector'> {
  const content = /<meta name="archon-base-path" content="([^"]*)"/.exec(html)?.[1];
  return {
    querySelector: () =>
      content === undefined ? null : ({ getAttribute: () => content } as unknown as Element),
  };
}

test('reads the base path the server announced', () => {
  expect(readBasePath(docWith('<meta name="archon-base-path" content="/tools/archon" />'))).toBe(
    '/tools/archon'
  );
});

test('is empty at the root, without a meta tag, and outside a browser', () => {
  expect(readBasePath(docWith('<meta name="archon-base-path" content="" />'))).toBe('');
  expect(readBasePath(docWith('<head></head>'))).toBe('');
  expect(readBasePath(undefined)).toBe('');
});
