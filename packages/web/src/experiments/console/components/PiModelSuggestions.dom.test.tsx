import { afterAll, afterEach, beforeEach, expect, test } from 'bun:test';
import { act, type ReactElement } from 'react';
import { installDom } from '../factory/test-dom.test-helpers';
import { invalidate } from '../store/cache';
import { K } from '../store/keys';
import type { ProviderModelCatalog } from '../skills';
import { AliasesPanel } from './AliasesPanel';
import { ModelTiersPanel } from './ModelTiersPanel';

const { mount, settle } = await installDom();

const piModel = { provider: 'pi', model: 'openai/gpt-5' };
let installCatalog: ProviderModelCatalog;
let unmount: (() => Promise<void>) | undefined;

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
  '/api/auth/me/ai-prefs': () => ({}),
  '/api/auth/providers': () => ({
    enabled: false,
    connections: [],
    available: [],
    subscriptionAvailable: [],
    agents: [],
  }),
  '/api/providers/pi/models?scope=install': () => installCatalog,
};

globalThis.fetch = Object.assign(
  async (input: RequestInfo | URL): Promise<Response> => {
    const read = reads[String(input)];
    if (!read) throw new Error(`the test fetched ${String(input)}`);
    return Response.json(read());
  },
  { preconnect: globalThis.fetch.preconnect }
);

const keys = [
  K.config,
  K.providers,
  K.userAiPrefs,
  K.providerConnections,
  K.providerModels('pi', 'install'),
];
function clearCache(): void {
  for (const key of keys) invalidate(key);
}

beforeEach(clearCache);
afterEach(async () => {
  await unmount?.();
  unmount = undefined;
});
afterAll(clearCache);

/** Opens the panel and focuses its Pi model field, which opens the suggestions. */
async function suggestions(panel: ReactElement, field: string): Promise<string> {
  const mounted = await mount(panel);
  unmount = mounted.unmount;
  await settle();
  const input = mounted.container.querySelector<HTMLInputElement>(`input[aria-label="${field}"]`);
  if (!input) throw new Error(`No ${field} field`);
  await act(async () => input.focus());
  await settle();
  return mounted.container.textContent ?? '';
}

const panels = [
  ['tiers', <ModelTiersPanel />, 'large model'],
  ['aliases', <AliasesPanel />, 'Model'],
] as const;

test.each(panels)(
  'the %s Pi field suggests the models the install connection offers',
  async (_name, panel, field) => {
    installCatalog = {
      state: 'models',
      models: [{ id: 'openai/gpt-5', label: 'GPT-5', reasoningLevels: ['low', 'high'] }],
    };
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
