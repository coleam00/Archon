import { expect, test } from 'bun:test';
import { Window } from 'happy-dom';
import { readBasePath } from './base-path';
import { BASE_PATH_META_NAME } from './base-path-meta';

function documentWith(head: string): Document {
  const window = new Window({ url: 'http://localhost' });
  window.document.write(`<!doctype html><html><head>${head}</head><body></body></html>`);
  return window.document as unknown as Document;
}

test('reads the base path from the meta tag the server announces', () => {
  const doc = documentWith(
    `<meta name="description" content="x" /><meta name="${BASE_PATH_META_NAME}" content="/tools/archon" />`
  );
  expect(readBasePath(doc)).toBe('/tools/archon');
});

test('is empty without the meta tag and outside a browser', () => {
  expect(readBasePath(documentWith('<meta name="description" content="x" />'))).toBe('');
  expect(readBasePath(undefined)).toBe('');
});
