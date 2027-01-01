import { afterAll, afterEach, expect, test } from 'bun:test';
import { act, type ReactElement } from 'react';
import { MemoryRouter } from 'react-router';
import { installDom } from '../factory/test-dom.test-helpers';
import type { InstalledPlugins, PluginMarketplace } from '../skills';
import { invalidate, useEntity } from '../store/cache';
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
const whoami = (mayAdmin: boolean): unknown => ({ by: null, byProof: null, role: null, mayAdmin });
let installed: InstalledPlugins;
let answers: Record<string, () => Response | Promise<Response>>;
let sent: unknown[] = [];
let questions: string[] = [];
let agree = true;
const realConfirm = globalThis.confirm;
globalThis.confirm = (question = ''): boolean => {
  questions.push(question);
  return agree;
};
afterAll(() => {
  globalThis.confirm = realConfirm;
});
let answerChange: () => Response | Promise<Response>;
globalThis.fetch = Object.assign(
  async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    if (init?.method?.toLowerCase() === 'post') {
      expect(String(input)).toBe('/api/plugins');
      sent.push(JSON.parse(String(init.body)));
      return answerChange();
    }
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
  sent = [];
  questions = [];
  agree = true;
  for (const key of [K.plugins, K.pluginMarketplace, K.whoami]) invalidate(key);
});

async function page(
  { plugins, broken = [] }: { plugins: Installed[]; broken?: InstalledPlugins['broken'] },
  market: PluginMarketplace['plugins'],
  overrides: Record<string, () => Response | Promise<Response>> = {},
  beside?: ReactElement
): Promise<HTMLElement> {
  installed = { plugins, broken, configured: [] };
  const plain = { ...installed, plugins: plugins.map(({ update: _update, ...rest }) => rest) };
  answers = {
    '/api/operator/whoami': () => json(whoami(true)),
    '/api/plugins': () => json(plain),
    '/api/plugins?updates=true': () => json(installed),
    '/api/plugins/marketplace': () =>
      json({ generatedAt: '', notice: 'Read the source', plugins: market }),
    ...overrides,
  };
  const mounted = await mount(
    <MemoryRouter>
      <PluginsPage />
      {beside}
    </MemoryRouter>
  );
  unmount = mounted.unmount;
  await settle();
  return mounted.container;
}
const button = (root: HTMLElement, label: string): HTMLButtonElement => {
  const found = [...root.querySelectorAll('button')].find(
    each => (each.getAttribute('aria-label') ?? each.textContent) === label
  );
  if (found === undefined) throw new Error(`no button '${label}'`);
  return found;
};
const click = async (root: HTMLElement, label: string): Promise<void> => {
  await act(async () => {
    button(root, label).click();
  });
  await settle();
};
/** What the page offers to do, but not Remove, which every installed plugin has. */
const offers = (root: HTMLElement): string[] =>
  [...root.querySelectorAll('button[aria-label]')]
    .map(each => each.getAttribute('aria-label') ?? '')
    .filter(label => /^(Install|Update) /.test(label));

test('only a plugin with an update offers the update', async () => {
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
  expect(offers(root)).toEqual(['Update acme/old']);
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
  expect(offers(root)).toEqual(['Update acme/edited']);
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
  expect(card('acme/tool')).toEndWith('Installed');
  expect(offers(root)).toEqual([]);
});

test('the marketplace offers an install only where it fits', async () => {
  const root = await page(
    {
      plugins: [plugin('Acme/Here')],
      broken: [
        {
          id: 'acme/bad',
          state: 'unreadable',
          message: 'Repair acme/bad',
          repairs: ['update', 'remove'],
        },
      ],
    },
    [
      listed('acme/here'),
      listed('acme/bad'),
      listed('acme/fits', { problems: [] }),
      listed('acme/newer', { compatible: false, archon: '>=9.0.0' }),
      listed('acme/stuck', { problems: ['acme/stuck has no release'] }),
    ]
  );
  expect(offers(root)).toEqual(['Update acme/bad', 'Install acme/fits']);
  expect(root.textContent).toContain('Needs Archon >=9.0.0');
  expect(root.textContent).toContain(
    "Its latest release can't be installed: acme/stuck has no release"
  );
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
  expect(offers(root)).toHaveLength(2);

  answer(json({ generatedAt: '', notice: '', plugins: [listed('acme/two')] }));
  await settle();
  expect(root.textContent).not.toContain('Searching…');
  expect(offers(root)).toEqual(['Install acme/two']);
});

test('no install is offered while the installed plugins are unknown', async () => {
  const root = await page({ plugins: [] }, [listed('acme/one')], {
    '/api/plugins': () => json({ error: 'unreadable' }, 500),
  });
  expect(root.textContent).toContain('acme/one');
  expect(offers(root)).toEqual([]);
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

test('installing an unreviewed plugin asks first, then says what was done', async () => {
  const root = await page({ plugins: [] }, [listed('acme/one')]);
  answerChange = () => json({ report: ['Installed acme/one'], needsRestart: true });
  agree = false;
  await click(root, 'Install acme/one');
  expect(questions).toEqual(['Install acme/one? Read the source']);
  expect(sent).toEqual([]);

  agree = true;
  await click(root, 'Install acme/one');
  expect(sent).toEqual([{ change: 'add', plugin: 'acme/one' }]);
  const status = root.querySelector('[role="status"]')?.textContent;
  expect(status).toContain('Installed acme/one');
  expect(status).toContain('Restart Archon');
});

test('an official plugin installs at once, and a workflow pack asks for no restart', async () => {
  const root = await page({ plugins: [] }, [listed('coleam00/pack', { official: true })]);
  answerChange = () => json({ report: ['Installed it'], needsRestart: false });
  await click(root, 'Install coleam00/pack');
  expect(questions).toEqual([]);
  expect(sent).toEqual([{ change: 'add', plugin: 'coleam00/pack' }]);
  expect(root.textContent).toContain('Installed it');
  expect(root.textContent).not.toContain('Restart Archon');
});

test('removing asks first, then reads the list again', async () => {
  const root = await page({ plugins: [plugin('acme/here')] }, []);
  answerChange = () => {
    answers['/api/plugins'] = answers['/api/plugins?updates=true'] = () =>
      json({ plugins: [], broken: [], configured: [] });
    return json({ report: ['Removed acme/here'], needsRestart: true });
  };
  agree = false;
  await click(root, 'Remove acme/here');
  expect(questions).toEqual(['Remove acme/here and the files it installed?']);
  expect(sent).toEqual([]);

  agree = true;
  await click(root, 'Remove acme/here');
  expect(root.querySelector('[role="status"]')?.textContent).toContain('Removed acme/here');
  expect(root.querySelector('[aria-label="Remove acme/here"]')).toBeNull();
});

test('a refused change shows why', async () => {
  const root = await page({ plugins: [plugin('acme/here')] }, []);
  answerChange = () => json({ error: 'another change is running' }, 422);
  await click(root, 'Remove acme/here');
  expect(root.querySelector('[role="alert"]')?.textContent).toContain('another change is running');
});

test('a broken plugin offers exactly the changes that accept it', async () => {
  const root = await page(
    {
      plugins: [],
      broken: [
        {
          id: 'acme/protocol',
          state: 'unavailable',
          message: 'Run: archon plugin update acme/protocol',
          repairs: ['update', 'remove'],
        },
        { id: 'stray', state: 'unreadable', message: 'Delete it by hand', repairs: [] },
      ],
    },
    []
  );
  const labels = [...root.querySelectorAll('button[aria-label]')].map(each =>
    each.getAttribute('aria-label')
  );
  expect(labels).toEqual(['Update acme/protocol', 'Remove acme/protocol']);
});

test('updating a plugin with an unreadable receipt asks, because it installs from GitHub', async () => {
  const root = await page(
    {
      plugins: [],
      broken: [
        { id: 'acme/bad', state: 'unreadable', message: 'Bad', repairs: ['update', 'remove'] },
      ],
    },
    []
  );
  agree = false;
  await click(root, 'Update acme/bad');
  expect(questions).toHaveLength(1);
  expect(questions[0]).toContain('github.com/acme/bad');
  expect(sent).toEqual([]);
});

test('a member sees the plugins, why they cannot change them, and no buttons', async () => {
  const root = await page({ plugins: [plugin('acme/here')] }, [listed('acme/one')], {
    '/api/operator/whoami': () => json(whoami(false)),
  });
  expect(root.textContent).toContain('acme/here');
  expect(root.textContent).toContain('Only the operator or an admin may change plugins.');
  expect(root.querySelectorAll('button[aria-label^="Remove"]')).toHaveLength(0);
  expect(offers(root)).toEqual([]);
});

test('a change reads what comes from packs again, also when it failed', async () => {
  const reads = { workflows: 0, graph: 0 };
  const PackReader = (): null => {
    useEntity(K.workflows('/project'), async () => ++reads.workflows);
    useEntity(K.packGraph('project', 'acme.kit'), async () => ++reads.graph);
    return null;
  };
  const root = await page({ plugins: [plugin('acme/kit')] }, [], {}, <PackReader />);
  expect(reads).toEqual({ workflows: 1, graph: 1 });
  answerChange = () => json({ report: [], needsRestart: false });
  await click(root, 'Remove acme/kit');
  expect(reads).toEqual({ workflows: 2, graph: 2 });
  answerChange = () => json({ error: 'no' }, 422);
  await click(root, 'Remove acme/kit');
  expect(reads).toEqual({ workflows: 3, graph: 3 });
});
