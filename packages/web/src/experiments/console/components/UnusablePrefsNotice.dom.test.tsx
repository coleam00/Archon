import { afterAll, afterEach, beforeEach, expect, test } from 'bun:test';
import { act, type ReactElement } from 'react';
import { installDom } from '../factory/test-dom.test-helpers';
import { invalidate } from '../store/cache';
import { K } from '../store/keys';
import type { UserAiPrefs } from '../skills';
import { AliasesPanel } from './AliasesPanel';
import { AssistantConfigPanel } from './AssistantConfigPanel';
import { ModelTiersPanel } from './ModelTiersPanel';

const { dom, mount, settle } = await installDom();

const opus = { provider: 'claude', model: 'opus' };
const gone = { provider: 'gone', model: 'old' };
let prefs: UserAiPrefs;
/** What the read after a save returns. */
let repaired: UserAiPrefs;
let patches: { path: string; body: unknown }[];
let unmount: (() => Promise<void>) | undefined;

const reads: Record<string, () => unknown> = {
  '/api/config': () => ({ config: { assistant: 'claude', assistants: {} }, database: 'sqlite' }),
  '/api/providers': () => ({ providers: [{ id: 'claude', displayName: 'Claude' }] }),
  '/api/auth/me/ai-prefs': () => prefs,
  '/api/auth/providers': () => ({ connections: [], agents: [] }),
  '/api/providers/pi/models': () => ({ models: [] }),
};

globalThis.fetch = Object.assign(
  async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const path = String(input);
    if (init?.method === 'PATCH') {
      patches.push({ path, body: JSON.parse(String(init.body)) });
      prefs = repaired;
      const { problems: _, ...saved } = repaired;
      return Response.json(saved);
    }
    const read = reads[path];
    if (!read) throw new Error(`the test fetched ${path}`);
    return Response.json(read());
  },
  { preconnect: globalThis.fetch.preconnect }
);

function clearCache(): void {
  for (const key of [K.config, K.providers, K.userAiPrefs, K.providerConnections, K.piModels]) {
    invalidate(key);
  }
}

beforeEach(() => {
  patches = [];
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

const notices = (container: HTMLElement): (string | null | undefined)[] =>
  [...container.querySelectorAll('[role="status"] li')].map(
    li => li.querySelector('span:last-of-type')?.textContent
  );

test.each<[string, ReactElement, UserAiPrefs, string, string, unknown]>([
  [
    'a tier',
    <ModelTiersPanel />,
    { tiers: { large: gone }, problems: [{ part: 'tiers', name: 'large', problem: 'P' }] },
    'Remove large',
    'tiers',
    { tiers: { large: null } },
  ],
  [
    'invalid tiers',
    <ModelTiersPanel />,
    { problems: [{ part: 'tiers', problem: 'P' }] },
    'Remove invalid tiers',
    'tiers',
    { tiers: {} },
  ],
  [
    'an alias',
    <AliasesPanel />,
    { aliases: { '@old': gone }, problems: [{ part: 'aliases', name: '@old', problem: 'P' }] },
    'Remove @old',
    'aliases',
    { aliases: { '@old': null } },
  ],
  [
    'invalid aliases',
    <AliasesPanel />,
    { problems: [{ part: 'aliases', problem: 'P' }] },
    'Remove invalid aliases',
    'aliases',
    { aliases: {} },
  ],
  [
    'the default',
    <AssistantConfigPanel />,
    { defaultModel: 'old', problems: [{ part: 'default', problem: 'P' }] },
    'Remove your default',
    'default',
    { provider: null, model: null },
  ],
])('%s that cannot be used shows at once and can be removed', async (...args) => {
  const [, panel, stored, button, route, body] = args;
  prefs = stored;
  repaired = {};
  const container = await open(panel);
  expect(notices(container)).toEqual(['P']);
  await click(container, button);
  expect(patches).toEqual([{ path: `/api/auth/me/ai-prefs/${route}`, body }]);
  expect(notices(container)).toEqual([]);
});

test('setting one tier again leaves another unusable one out of the save, and its notice stays', async () => {
  const small = { part: 'tiers', name: 'small', problem: 'small P' } as const;
  const large = { part: 'tiers', name: 'large', problem: 'large P' } as const;
  prefs = { tiers: { small: gone, large: gone }, problems: [small, large] };
  repaired = { tiers: { small: { ...opus, model: 'old' }, large: gone }, problems: [large] };
  const container = await open(<ModelTiersPanel />);
  await click(container, 'Set again');
  const select = container.querySelector('select');
  if (!select) throw new Error('No provider select');
  expect(select.value).toBe('gone');
  await act(async () => {
    select.value = 'claude';
    select.dispatchEvent(new dom.Event('change', { bubbles: true }) as unknown as Event);
  });
  await click(container, 'Save changes');
  // The server refuses an entry whose provider is not installed.
  expect(patches[0]?.body).toEqual({ tiers: { small: { provider: 'claude', model: 'old' } } });
  expect(notices(container)).toEqual(['large P']);
});
