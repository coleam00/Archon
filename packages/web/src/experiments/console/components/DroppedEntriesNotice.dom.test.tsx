import { afterAll, afterEach, beforeEach, expect, test } from 'bun:test';
import { act, type ReactElement } from 'react';
import { installDom } from '../factory/test-dom.test-helpers';
import { invalidate } from '../store/cache';
import { K } from '../store/keys';
import type { SettingsScope, UpdatedUserAiPrefs, UserAiPrefs } from '../skills';
import { AliasesPanel } from './AliasesPanel';
import { ModelTiersPanel } from './ModelTiersPanel';

const { dom, mount, settle } = await installDom();

const opus = { provider: 'claude', model: 'opus' };
let prefs: UserAiPrefs;
/** Holds reads of the preferences until it resolves. */
let readGate: Promise<void> | undefined;
let unmount: (() => Promise<void>) | undefined;
let dropped: UpdatedUserAiPrefs['dropped'];
let patches: { path: string; body: unknown }[];

const catalog = (credentialScope: SettingsScope) => ({
  status: 'ready',
  source: 'runtime',
  credentialScope,
  models: [{ id: 'opus', effortLevels: ['low', 'high'] }],
});

const reads: Record<string, () => unknown> = {
  '/api/config': () => ({
    config: { assistant: 'claude', assistants: {}, tiers: { large: opus } },
    database: 'sqlite',
  }),
  '/api/providers': () => ({
    providers: [{ id: 'claude', displayName: 'Claude', effortLevels: ['low', 'high'] }],
  }),
  '/api/auth/me/ai-prefs': async () => {
    await readGate;
    return prefs;
  },
  '/api/auth/providers': () => ({ connections: [], agents: [] }),
  '/api/providers/claude/model-catalog?scope=install': () => catalog('install'),
  '/api/providers/claude/model-catalog?scope=user': () => catalog('user'),
  '/api/providers/pi/models': () => ({ models: [] }),
};

globalThis.fetch = Object.assign(
  async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const path = String(input);
    if (init?.method === 'PATCH') {
      patches.push({ path, body: JSON.parse(String(init.body)) });
      return Response.json({ ...prefs, dropped });
    }
    const read = reads[path];
    if (!read) throw new Error(`the test fetched ${path}`);
    return Response.json(await read());
  },
  { preconnect: globalThis.fetch.preconnect }
);

function clearCache(): void {
  invalidate(K.providerModelCatalogs('install'), { discardData: true });
  invalidate(K.providerModelCatalogs('user'), { discardData: true });
  for (const key of [K.config, K.providers, K.userAiPrefs, K.providerConnections, K.piModels]) {
    invalidate(key);
  }
}

beforeEach(() => {
  patches = [];
  dropped = undefined;
  readGate = undefined;
  clearCache();
});
afterEach(async () => {
  await unmount?.();
  unmount = undefined;
});
afterAll(clearCache);

async function open(panel: ReactElement): Promise<HTMLElement> {
  const mounted = await mount(panel);
  unmount = mounted.unmount;
  await settle();
  return mounted.container;
}

async function click(container: HTMLElement, text: string): Promise<void> {
  const button = [...container.querySelectorAll('button')].find(b => b.textContent === text);
  if (!button) throw new Error(`No button '${text}'`);
  await act(async () => button.click());
  await settle();
}

async function choose(container: HTMLElement, selector: string, value: string): Promise<void> {
  const select = container.querySelector<HTMLSelectElement>(selector);
  if (!select) throw new Error(`No select '${selector}'`);
  await act(async () => {
    select.value = value;
    select.dispatchEvent(new dom.Event('change', { bubbles: true }) as unknown as Event);
  });
}

const notice = (container: HTMLElement): string | undefined =>
  container.querySelector('[role="status"]')?.textContent ?? undefined;

test('a tiers save leaves tiers it did not load to the server and names the removed one', async () => {
  // The stored `small` is not valid, so the read leaves it out and its row shows "Default".
  prefs = { tiers: { large: opus } };
  dropped = { kind: 'entries', names: ['small'] };
  const container = await open(<ModelTiersPanel />);
  await click(container, 'Just me');
  await choose(container, 'select[aria-label="large effort"]', 'high');
  await click(container, 'Save changes');

  expect(patches).toEqual([
    {
      path: '/api/auth/me/ai-prefs/tiers',
      body: { tiers: { large: { ...opus, effort: 'high' } } },
    },
  ]);
  expect(notice(container)).toContain("'small'");

  // The next save removes nothing, so the notice goes.
  dropped = undefined;
  await choose(container, 'select[aria-label="large effort"]', 'low');
  await click(container, 'Save changes');
  expect(patches).toHaveLength(2);
  expect(notice(container)).toBeUndefined();
});

test('a save shows the returned tier immediately and can unset it after the refresh', async () => {
  prefs = { tiers: { large: opus } };
  const container = await open(<ModelTiersPanel />);
  await click(container, 'Just me');
  const gate = Promise.withResolvers<void>();
  readGate = gate.promise;
  // The PATCH response includes a small tier added since the first read.
  prefs = { tiers: { small: opus, large: { ...opus, effort: 'high' } } };
  await choose(container, 'select[aria-label="large effort"]', 'high');
  await click(container, 'Save changes');
  try {
    expect(patches.map(p => p.body)).toEqual([{ tiers: { large: { ...opus, effort: 'high' } } }]);
    expect(container.querySelector<HTMLSelectElement>('[aria-label="small provider"]')?.value).toBe(
      'claude'
    );
    expect(container.querySelector('fieldset')?.disabled).toBe(true);
  } finally {
    gate.resolve();
    await settle();
  }
  expect(container.querySelector('fieldset')?.disabled).toBe(false);
  await choose(container, 'select[aria-label="small provider"]', '');
  await click(container, 'Save changes');
  expect(patches[1]?.body).toEqual({ tiers: { small: null } });
});

test('an install tiers save omits untouched blank rows', async () => {
  prefs = {};
  const container = await open(<ModelTiersPanel />);
  await choose(container, 'select[aria-label="large effort"]', 'high');
  await click(container, 'Save changes');
  expect(patches).toEqual([
    {
      path: '/api/config/tiers',
      body: { tiers: { large: { ...opus, effort: 'high' } } },
    },
  ]);
});

test('an aliases save names the removed entries', async () => {
  prefs = { aliases: { '@keep': opus } };
  dropped = { kind: 'entries', names: ['@old', 'bare'] };
  const container = await open(<AliasesPanel />);
  await click(container, 'Just me');
  await choose(container, 'select[aria-label="Effort"]', 'high');
  await click(container, 'Save changes');
  expect(notice(container)).toContain("'@old', 'bare'");
});

test.each([
  ['tiers', <ModelTiersPanel />, 'large effort'],
  ['aliases', <AliasesPanel />, 'Effort'],
])('a %s save says when all of them were removed', async (column, panel, effortLabel) => {
  prefs = { tiers: { large: opus }, aliases: { '@keep': opus } };
  dropped = { kind: 'all' };
  const container = await open(panel);
  await click(container, 'Just me');
  await choose(container, `select[aria-label="${effortLabel}"]`, 'high');
  await click(container, 'Save changes');
  expect(notice(container)).toContain(column);
  expect(notice(container)).toMatch(/\ball\b/);
});
