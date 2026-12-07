import { afterAll, beforeEach, expect, test } from 'bun:test';
import { act } from 'react';
import { installDom } from '../factory/test-dom.test-helpers';
import { invalidate } from '../store/cache';
import { K } from '../store/keys';
import type { UpdatedUserAiPrefs, UserAiPrefs } from '../skills';
import { AliasesPanel } from './AliasesPanel';
import { ModelTiersPanel } from './ModelTiersPanel';

const { dom, mount, settle } = await installDom();

const opus = { provider: 'claude', model: 'opus' };
let prefs: UserAiPrefs;
let dropped: UpdatedUserAiPrefs['dropped'];
let patches: { path: string; body: unknown }[];

const reads: Record<string, () => unknown> = {
  '/api/config': () => ({ config: { assistant: 'claude', assistants: {} }, database: 'sqlite' }),
  '/api/providers': () => ({
    providers: [{ id: 'claude', displayName: 'Claude', effortLevels: ['low', 'high'] }],
  }),
  '/api/auth/me/ai-prefs': () => prefs,
  '/api/auth/providers': () => ({ connections: [], agents: [] }),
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
  dropped = undefined;
  clearCache();
});
afterAll(clearCache);

async function click(container: HTMLElement, text: string): Promise<void> {
  const button = [...container.querySelectorAll('button')].find(b => b.textContent === text);
  if (!button) throw new Error(`No button '${text}'`);
  await act(async () => button.click());
  await settle();
}

async function chooseEffort(container: HTMLElement, label: string, effort: string): Promise<void> {
  const select = container.querySelector<HTMLSelectElement>(`select[aria-label="${label}"]`);
  if (!select) throw new Error(`No select '${label}'`);
  await act(async () => {
    select.value = effort;
    select.dispatchEvent(new dom.Event('change', { bubbles: true }) as unknown as Event);
  });
}

const notice = (container: HTMLElement): string | undefined =>
  container.querySelector('[role="status"]')?.textContent ?? undefined;

test('a tiers save leaves tiers it did not load to the server and names the removed one', async () => {
  // The stored `small` is not valid, so the read leaves it out and its row shows "Default".
  prefs = { tiers: { large: opus } };
  dropped = { kind: 'entries', names: ['small'] };
  const { container, unmount } = await mount(<ModelTiersPanel />);
  await settle();
  await click(container, 'Just me');
  await chooseEffort(container, 'large effort', 'high');
  await click(container, 'Save changes');

  expect(patches).toEqual([
    {
      path: '/api/auth/me/ai-prefs/tiers',
      body: { tiers: { large: { ...opus, effort: 'high' } } },
    },
  ]);
  expect(notice(container)).toBe("Also removed stored tiers that were not valid: 'small'.");

  // The next save removes nothing, so the notice goes.
  dropped = undefined;
  await chooseEffort(container, 'large effort', 'low');
  await click(container, 'Save changes');
  expect(patches).toHaveLength(2);
  expect(notice(container)).toBeUndefined();
  await unmount();
});

test.each([
  [
    { kind: 'entries' as const, names: ['@old', 'bare'] },
    "Also removed stored aliases that were not valid: '@old', 'bare'.",
  ],
  [
    { kind: 'all' as const },
    'The stored aliases could not be parsed, so all of them were removed.',
  ],
])('an aliases save says what it removed: %j', async (removed, sentence) => {
  prefs = { aliases: { '@keep': opus } };
  dropped = removed;
  const { container, unmount } = await mount(<AliasesPanel />);
  await settle();
  await click(container, 'Just me');
  await chooseEffort(container, 'Effort', 'high');
  await click(container, 'Save changes');
  expect(notice(container)).toBe(sentence);
  await unmount();
});
