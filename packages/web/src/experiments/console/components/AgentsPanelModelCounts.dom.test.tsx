import { afterAll, afterEach, beforeEach, expect, test } from 'bun:test';
import { act, type ReactElement } from 'react';
import { installDom } from '../factory/test-dom.test-helpers';
import { invalidate } from '../store/cache';
import { K } from '../store/keys';
import type { AgentCredentialStatus, ProviderModelCatalog, StoredCredentialList } from '../skills';
import { AgentsPanel } from './AgentsPanel';

const { mount, settle } = await installDom();

let installCatalog: ProviderModelCatalog;
let userCatalog: ProviderModelCatalog;
/** Whether Pi spends a stored install default (the scope its model counts come from). */
let piSpendsStored: boolean;
let stored: StoredCredentialList;
/** Every change the panel sent: method, path and body. */
let writes: { method: string; path: string; body: unknown }[];
let unmount: (() => Promise<void>) | undefined;

const backend = (vendor: string): AgentCredentialStatus => ({
  vendor,
  displayName: vendor,
  kinds: ['api_key'],
  connected: piSpendsStored ? 'api_key' : null,
  connectionConsumed: piSpendsStored,
  subscriptionAvailable: false,
  installEnv: !piSpendsStored,
  usable: true,
});

const reads: Record<string, () => unknown> = {
  '/api/operator/whoami': () => ({
    by: { declared: 'op' },
    byProof: 'declared',
    role: 'operator',
    mayAdmin: true,
  }),
  '/api/auth/providers': () => ({
    available: [],
    subscriptionAvailable: [],
    agents: [
      {
        id: 'pi',
        displayName: 'Pi',
        catalog: 'static',
        readiness: 'ready',
        credentials: [backend('groq'), backend('openai')],
      },
    ],
  }),
  '/api/credential/list': () => stored,
  '/api/providers/pi/models?scope=install': () => installCatalog,
  '/api/providers/pi/models?scope=user': () => userCatalog,
};

globalThis.fetch = Object.assign(
  async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const path = String(input);
    const method = init?.method ?? 'GET';
    if (method !== 'GET') {
      writes.push({ method, path, body: init?.body ? JSON.parse(String(init.body)) : undefined });
      return Response.json({ success: true });
    }
    const read = reads[path];
    if (!read) throw new Error(`the test fetched ${path}`);
    return Response.json(read());
  },
  { preconnect: globalThis.fetch.preconnect }
);

// The model listings live under `provider-connections`, so that prefix clears them too.
function clearCache(): void {
  invalidate(K.providerConnections);
}

beforeEach(() => {
  clearCache();
  piSpendsStored = false;
  stored = { credentials: [], defaults: [] };
  writes = [];
  installCatalog = {
    state: 'models',
    models: [{ id: 'openai/gpt-5', label: 'GPT-5', reasoningLevels: ['low', 'high'] }],
  };
  userCatalog = {
    state: 'models',
    models: [
      { id: 'groq/llama-4', label: 'Llama 4' },
      { id: 'groq/qwen-3', label: 'Qwen 3' },
    ],
  };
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

test.each([
  [true, '2 models'],
  [false, '1 model'],
])(
  'the Agents panel counts Pi models through the stored credentials when Pi spends one (%s)',
  async (spends, count) => {
    piSpendsStored = spends;
    // The install listing has one openai model; the stored-credential listing has two groq models.
    const text = (await open(<AgentsPanel />)).textContent ?? '';
    expect(text).toContain(count);
  }
);

async function press(container: HTMLElement, label: string): Promise<void> {
  const button = [...container.querySelectorAll('button')].find(b => b.textContent === label);
  if (!button) throw new Error(`No ${label} button`);
  await act(async () => button.click());
  await settle();
}

test('choosing, clearing and removing a stored credential name the vendor and the credential', async () => {
  const setAt = '2026-12-01T00:00:00Z';
  stored = {
    credentials: [{ vendor: 'groq', name: 'team', kind: 'api_key' }],
    defaults: [],
  };
  const container = await open(<AgentsPanel />);
  expect(container.textContent).toContain('no install default');

  // The refetch after the change reads the default the server now holds.
  stored = {
    ...stored,
    defaults: [
      {
        vendor: 'groq',
        projectKey: null,
        name: 'team',
        setBy: 'operator',
        setAt,
        projectName: null,
        missing: false,
      },
    ],
  };
  await press(container, 'Use as default');
  expect(container.textContent).toContain("spends 'team' (install default)");
  await press(container, 'Clear default');
  await press(container, 'Remove');

  expect(writes).toEqual([
    { method: 'POST', path: '/api/credential/use', body: { vendor: 'groq', name: 'team' } },
    { method: 'POST', path: '/api/credential/use', body: { vendor: 'groq', clear: true } },
    { method: 'DELETE', path: '/api/auth/providers/groq/team', body: undefined },
  ]);
});
