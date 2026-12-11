import { afterAll, afterEach, beforeEach, expect, test } from 'bun:test';
import { act, type ReactElement } from 'react';
import { installDom } from '../factory/test-dom.test-helpers';
import { invalidate } from '../store/cache';
import { K } from '../store/keys';
import type { AgentCredentialStatus, ProviderModelCatalog } from '../skills';
import { AgentsPanel } from './AgentsPanel';
import { AliasesPanel } from './AliasesPanel';
import { AssistantConfigPanel } from './AssistantConfigPanel';
import { ModelTiersPanel } from './ModelTiersPanel';

const { mount, settle } = await installDom();

const piModel = { provider: 'pi', model: 'openai/gpt-5' };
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
  '/api/config': () => ({
    config: {
      assistant: 'pi',
      assistants: {},
      tiers: { large: piModel },
      aliases: { '@pi': piModel },
    },
    database: 'sqlite',
  }),
  '/api/providers': () => ({
    providers: [{ id: 'pi', displayName: 'Pi', effortLevels: ['low', 'high'] }],
  }),
  '/api/auth/me/ai-prefs': () => ({ defaultProvider: 'pi' }),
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
  for (const key of [K.config, K.providers, K.userAiPrefs, K.providerConnections]) invalidate(key);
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

/** Opens the panel and focuses one Pi model field, which opens its suggestions. */
async function suggestions(panel: ReactElement, field: string): Promise<string> {
  const container = await open(panel);
  const input = container.querySelector<HTMLInputElement>(`input[aria-label="${field}"]`);
  if (!input) throw new Error(`No ${field} field`);
  await act(async () => input.focus());
  await settle();
  return container.textContent ?? '';
}

const panels = [
  ['tiers', <ModelTiersPanel />, 'large model'],
  ['aliases', <AliasesPanel />, 'Model'],
] as const;

test.each(panels)(
  'the %s Pi field suggests the models the install connection offers',
  async (_name, panel, field) => {
    const text = await suggestions(panel, field);
    expect(text).toContain('openai/gpt-5');
    expect(text).toContain('reasoning: low · high');
  }
);

test.each(panels)(
  'the %s Pi field says why a failed lookup lists nothing',
  async (_name, panel, field) => {
    installCatalog = { state: 'failed', reason: 'the stored key was revoked' };
    const text = await suggestions(panel, field);
    expect(text).toContain('Model lookup failed: the stored key was revoked');
    expect(text).not.toContain('No listed match');
  }
);

test.each([
  ['install default', 'Install default chat model', 'openai/gpt-5', 'groq/llama-4'],
  ['personal default', 'Your default chat model', 'groq/llama-4', 'openai/gpt-5'],
])(
  'the Assistant config %s field suggests its own scope’s models',
  async (_name, field, offered, other) => {
    const text = await suggestions(<AssistantConfigPanel />, field);
    expect(text).toContain(offered);
    expect(text).not.toContain(other);
  }
);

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

test('connecting or removing a credential refetches the Pi listing a field shows', async () => {
  const container = await open(<ModelTiersPanel />);
  // The field's value (openai/gpt-5) is its search query, so the new model matches it.
  installCatalog = { state: 'models', models: [{ id: 'openai/gpt-5-mini', label: 'GPT-5 mini' }] };
  // What the connect, disconnect and subscription login handlers invalidate.
  await act(async () => invalidate(K.providerConnections));
  await settle();
  const input = container.querySelector<HTMLInputElement>('input[aria-label="large model"]');
  if (!input) throw new Error('No large model field');
  await act(async () => {
    input.focus();
  });
  await settle();
  expect(container.textContent).toContain('openai/gpt-5-mini');
});
