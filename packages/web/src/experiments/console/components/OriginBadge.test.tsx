import { expect, test } from 'bun:test';
import { renderToStaticMarkup } from 'react-dom/server';
import { OriginBadge } from './OriginBadge';

test('a known platform keeps its label', () => {
  expect(renderToStaticMarkup(<OriginBadge origin="web" />)).toContain('>Web</span>');
});

test('any other platform shows its recorded id', () => {
  expect(renderToStaticMarkup(<OriginBadge origin="matrix" />)).toContain('>matrix</span>');
});

test('no recorded platform shows a dash', () => {
  expect(renderToStaticMarkup(<OriginBadge origin={null} />)).toContain('>—</span>');
});
