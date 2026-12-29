import { afterEach, expect, test } from 'bun:test';
import { act } from 'react';
import { MemoryRouter } from 'react-router';
import { installDom } from '../factory/test-dom.test-helpers';
import type { InstalledPlugins, PluginMarketplace } from '../skills';
import { invalidate } from '../store/cache';
import { K } from '../store/keys';

const { mount, settle } = await installDom();
// Loaded after the window exists: react-dom reads it when it loads.
const { PluginsPage } = await import('./PluginsPage');

type Installed = InstalledPlugins['plugins'][number];
const plugin = (id: string, more: Partial<Installed> = {}): Installed => ({
  id,
  kind: 'forge',
  name: id.split('/')[1] ?? id,
  tag: 'v1',
  commit: 'a'.repeat(40),
  archon: null,
  ...more,
});
const listed = (
  id: string,
  more: Partial<PluginMarketplace['plugins'][number]> = {}
): PluginMarketplace['plugins'][number] => ({
  id,
  kind: 'provider',
  name: id.split('/')[1] ?? id,
  description: `About ${id}`,
  official: false,
  archived: false,
  archon: null,
  pushedAt: '2026-12-01T00:00:00Z',
  compatible: true,
  installCommand: `archon plugin add ${id}`,
  ...more,
});

const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
let installed: InstalledPlugins;
let answers: Record<string, () => Response | Promise<Response>>;
globalThis.fetch = Object.assign(
  async (input: RequestInfo | URL): Promise<Response> => {
    const answer = answers[String(input)];
    if (answer === undefined) throw new Error(`the test fetched ${String(input)}`);
    return answer();
  },
  { preconnect: globalThis.fetch.preconnect }
);

let unmount: (() => Promise<void>) | undefined;
afterEach(async () => {
  await unmount?.();
  unmount = undefined;
  for (const key of [K.plugins, K.pluginMarketplace]) invalidate(key);
});

async function page(
  { plugins, broken = [] }: { plugins: Installed[]; broken?: InstalledPlugins['broken'] },
  market: PluginMarketplace['plugins'],
  overrides: Record<string, () => Response | Promise<Response>> = {}
): Promise<HTMLElement> {
  installed = { plugins, broken, configured: [] };
  const plain = { ...installed, plugins: plugins.map(({ update: _update, ...rest }) => rest) };
  answers = {
    '/api/plugins': () => json(plain),
    '/api/plugins?updates=true': () => json(installed),
    '/api/plugins/marketplace': () =>
      json({ generatedAt: '', notice: 'Read the source', plugins: market }),
    ...overrides,
  };
  const mounted = await mount(
    <MemoryRouter>
      <PluginsPage />
    </MemoryRouter>
  );
  unmount = mounted.unmount;
  await settle();
  return mounted.container;
}
const commands = (root: HTMLElement): (string | null)[] =>
  [...root.querySelectorAll('code')].map(code => code.textContent);

test('only a plugin with an update offers the update command', async () => {
  const root = await page(
    {
      plugins: [
        plugin('acme/old', { update: { state: 'available', tag: 'v2', commit: 'b'.repeat(40) } }),
        plugin('acme/new', { update: { state: 'current' } }),
        plugin('acme/stuck', {
          update: { state: 'blocked', tag: 'v3', commit: 'c'.repeat(40), reason: 'needs Archon 9' },
        }),
      ],
    },
    []
  );
  expect(commands(root)).toEqual(['archon plugin update acme/old']);
  expect(root.textContent).toContain('An update installs v2');
  expect(root.textContent).toContain('Up to date');
  expect(root.textContent).toContain('needs Archon 9');
});

test('a pack from a folder shows its folder and files, and nothing of GitHub', async () => {
  const fromFolder = (id: string, update: Installed['update']): Installed =>
    plugin(id, {
      kind: 'workflow-pack',
      tag: null,
      commit: null,
      folder: { path: `/packs/${id}`, digest: 'd'.repeat(40) },
      update,
    });
  const root = await page(
    {
      plugins: [
        fromFolder('acme/edited', { state: 'available', folder: '/packs/acme/edited' }),
        fromFolder('acme/moved', { state: 'blocked', folder: '/packs/acme/moved', reason: 'gone' }),
        fromFolder('acme/same', { state: 'current' }),
      ],
    },
    []
  );
  expect(root.textContent).toContain('/packs/acme/edited');
  expect(root.textContent).toContain(`files ${'d'.repeat(12)}`);
  expect(root.textContent).toContain("Can't update from the folder: gone");
  expect(root.textContent).toContain('Up to date');
  expect(root.textContent).not.toContain('commit');
  expect(root.querySelectorAll('a[href*="github.com"]')).toHaveLength(0);
  expect(commands(root)).toEqual(['archon plugin update acme/edited']);
});

test('a listed plugin does not read as installed when a pack from a folder has its id', async () => {
  const folder = { path: '/packs/kit', digest: 'd'.repeat(40) };
  const root = await page(
    { plugins: [plugin('acme/kit', { tag: null, commit: null, folder }), plugin('acme/tool')] },
    [listed('Acme/kit'), listed('acme/tool')]
  );
  const card = (id: string): string =>
    [...root.querySelectorAll('li')].find(li => li.textContent?.includes(`About ${id}`))
      ?.textContent ?? '';
  expect(card('Acme/kit')).toContain('Not installed: a pack from a folder has this id');
  expect(card('Acme/kit')).toContain('archon plugin remove acme/kit');
  expect(card('acme/tool')).toEndWith('Installed');
  expect(commands(root)).toEqual([]);
});

test('the marketplace offers an install only where it fits', async () => {
  const root = await page(
    {
      plugins: [plugin('Acme/Here')],
      broken: [{ id: 'acme/bad', state: 'unreadable', message: 'Repair acme/bad' }],
    },
    [
      listed('acme/here'),
      listed('acme/bad'),
      listed('acme/fits'),
      listed('acme/newer', { compatible: false, archon: '>=9.0.0' }),
    ]
  );
  expect(commands(root)).toEqual(['archon plugin add acme/fits']);
  expect(root.textContent).toContain('Needs Archon >=9.0.0');
  expect(root.textContent).toContain('Read the source');
  expect(root.textContent).toContain('Repair acme/bad');
});

test('a search keeps the last results, marked as searching, until the server answers', async () => {
  let answer = (_response: Response): void => undefined;
  const pending = new Promise<Response>(resolve => {
    answer = resolve;
  });
  const root = await page({ plugins: [] }, [listed('acme/one'), listed('acme/two')], {
    '/api/plugins/marketplace?search=two+acme': () => pending,
  });
  const input = root.querySelector('input');
  if (input === null) throw new Error('no search field');
  await act(async () => {
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), 'value')?.set?.call(
      input,
      'two acme '
    );
    input.dispatchEvent(new window.Event('input', { bubbles: true }));
  });
  await act(() => new Promise(resolve => setTimeout(resolve, 300)));
  expect(root.textContent).toContain('Searching…');
  expect(commands(root)).toHaveLength(2);

  answer(json({ generatedAt: '', notice: '', plugins: [listed('acme/two')] }));
  await settle();
  expect(root.textContent).not.toContain('Searching…');
  expect(commands(root)).toEqual(['archon plugin add acme/two']);
});

test('no install is offered while the installed plugins are unknown', async () => {
  const root = await page({ plugins: [] }, [listed('acme/one')], {
    '/api/plugins': () => json({ error: 'unreadable' }, 500),
  });
  expect(root.textContent).toContain('acme/one');
  expect(commands(root)).toEqual([]);
});

test('a failed update check does not leave the earlier answer on the page', async () => {
  const root = await page({ plugins: [plugin('acme/here', { update: { state: 'current' } })] }, []);
  expect(root.textContent).toContain('Up to date');
  answers['/api/plugins?updates=true'] = () => json({ error: 'no git' }, 500);
  await act(async () => {
    invalidate(K.plugins);
  });
  await settle();
  expect(root.textContent).toContain('no git');
  expect(root.textContent).not.toContain('Up to date');
});

test('a failed read of one part leaves the others on the page', async () => {
  const root = await page({ plugins: [plugin('acme/here')] }, [], {
    '/api/plugins?updates=true': () => json({ error: 'no git' }, 500),
    '/api/plugins/marketplace': () => json({ error: 'archon.diy is down' }, 503),
  });
  expect(root.textContent).toContain('acme/here');
  expect(root.textContent).not.toContain('Checking for an update');
  const alerts = [...root.querySelectorAll('[role="alert"]')].map(alert => alert.textContent);
  expect(alerts).toHaveLength(2);
  expect(alerts.join()).toContain('no git');
  expect(alerts.join()).toContain('archon.diy is down');
});
