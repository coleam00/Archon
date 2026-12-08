import { expect, test } from 'bun:test';
import { renderToStaticMarkup } from 'react-dom/server';
import { OriginBadge } from './OriginBadge';

test.each([
  ['web', 'Web', 'lucide-globe'],
  ['cli', 'CLI', 'lucide-terminal'],
  ['slack', 'Slack', 'lucide-hash'],
  ['telegram', 'Telegram', 'lucide-send'],
  ['discord', 'Discord', 'lucide-message-circle'],
  ['github', 'GitHub', 'lucide-git-branch'],
])('platform %p keeps its label %p and its icon', (origin, label, icon) => {
  const html = renderToStaticMarkup(<OriginBadge origin={origin} />);
  expect(html).toContain(`>${label}</span>`);
  expect(html).toContain(`lucide ${icon} `);
});

test('any other platform shows its recorded id with the neutral icon', () => {
  const html = renderToStaticMarkup(<OriginBadge origin="matrix" />);
  expect(html).toContain('>matrix</span>');
  expect(html).toContain('lucide lucide-circle-dot ');
});

test('no recorded platform shows a dash and no icon', () => {
  const html = renderToStaticMarkup(<OriginBadge origin={null} />);
  expect(html).toContain('>—</span>');
  expect(html).not.toContain('<svg');
});
