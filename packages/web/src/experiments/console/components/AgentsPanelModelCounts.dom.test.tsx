import { afterAll, afterEach, beforeEach, expect, test } from 'bun:test';
import type { ReactElement } from 'react';
import { installDom } from '../factory/test-dom.test-helpers';
import { invalidate } from '../store/cache';
import { K } from '../store/keys';
import type { AgentCredentialStatus, ProviderModelCatalog } from '../skills';
import { AgentsPanel } from './AgentsPanel';

const { mount, settle } = await installDom();

let installCatalog: ProviderModelCatalog;
let userCatalog: ProviderModelCatalog;
/** Whether the caller can connect credentials of their own (the Agents panel's scope). */
let connectEnabled: boolean;
let unmount: (() => Promise<void>) | undefined;

const connected = (vendor: string): AgentCredentialStatus => ({
  vendor,
  displayName: vendor,
  kinds: ['api_key'],
  connected: 'api_key',
  connectionConsumed: true,
  subscriptionAvailable: false,
  installEnv: false,
  usable: true,
});

const reads: Record<string, () => unknown> = {
  '/api/auth/providers': () => ({
    enabled: connectEnabled,
    connections: [],
    available: [],
    subscriptionAvailable: [],
    agents: [
      {
        id: 'pi',
        displayName: 'Pi',
        catalog: 'static',
        readiness: 'ready',
        credentials: [connected('groq'), connected('openai')],
      },
    ],
  }),
  '/api/providers/pi/models?scope=install': () => installCatalog,
  '/api/providers/pi/models?scope=user': () => userCatalog,
};

globalThis.fetch = Object.assign(
  async (input: RequestInfo | URL): Promise<Response> => {
    const read = reads[String(input)];
    if (!read) throw new Error(`the test fetched ${String(input)}`);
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
  connectEnabled = false;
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
  'the Agents panel counts Pi models from the caller’s connections when they can connect (%s)',
  async (enabled, count) => {
    connectEnabled = enabled;
    // The install listing has one openai model; the user listing has two groq models.
    const text = (await open(<AgentsPanel />)).textContent ?? '';
    expect(text).toContain(count);
  }
);
