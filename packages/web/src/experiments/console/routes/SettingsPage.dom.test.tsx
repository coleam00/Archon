import { afterAll, afterEach, beforeEach, expect, test } from 'bun:test';
import { installDom } from '../factory/test-dom.test-helpers';
import { AgentsPanel } from '../components/AgentsPanel';
import { AliasesPanel } from '../components/AliasesPanel';
import { AssistantConfigPanel } from '../components/AssistantConfigPanel';
import { ModelTiersPanel } from '../components/ModelTiersPanel';
import { invalidate } from '../store/cache';
import { K } from '../store/keys';

const { mount, settle } = await installDom();

/** The providers the server has registered; null while it restarts and answers nothing. */
let registered: string[] | null;
const providers = (): { id: string; displayName: string }[] =>
  (registered ?? []).map(id => ({ id, displayName: `The ${id} agent` }));
const reads: Record<string, () => unknown> = {
  '/api/config': () => ({
    config: { assistant: 'claude', assistants: {}, tiers: {}, aliases: {} },
    database: 'sqlite',
  }),
  '/api/providers': () => ({ providers: providers() }),
  '/api/auth/me/ai-prefs': () => ({}),
  '/api/auth/providers': () => ({
    available: [],
    subscriptionAvailable: [],
    agents: providers().map(each => ({ ...each, catalog: 'dynamic', credentials: [] })),
  }),
  '/api/credential/list': () => ({ credentials: [], defaults: [] }),
  '/api/operator/whoami': () => ({ by: null, byProof: null, role: null, mayAdmin: true }),
};
globalThis.fetch = Object.assign(
  async (input: RequestInfo | URL): Promise<Response> => {
    if (registered === null) throw new Error('Failed to fetch');
    const path = String(input);
    if (/^\/api\/providers\/[^/]+\/models\?/.test(path))
      return Response.json({ state: 'unsupported' });
    const read = reads[path];
    if (!read) throw new Error(`the test fetched ${path}`);
    return Response.json(read());
  },
  { preconnect: globalThis.fetch.preconnect }
);

function clearCache(): void {
  for (const key of [K.config, K.providers, K.userAiPrefs, K.providerConnections, K.whoami])
    invalidate(key);
}
let unmount: (() => Promise<void>) | undefined;
beforeEach(clearCache);
afterEach(async () => {
  await unmount?.();
  unmount = undefined;
});
afterAll(clearCache);

/** Goes to Settings, from another page when it was open before; gives each section's text. */
async function visit(): Promise<Record<string, string>> {
  await unmount?.();
  const mounted = await mount(
    <>
      <ModelTiersPanel />
      <AliasesPanel />
      <AgentsPanel />
      <AssistantConfigPanel />
    </>
  );
  unmount = mounted.unmount;
  await settle();
  return Object.fromEntries(
    [...mounted.container.querySelectorAll('section')].map(section => [
      section.querySelector('h2')?.textContent ?? '',
      section.textContent ?? '',
    ])
  );
}

test('Agents and Defaults list a provider registered since the last visit', async () => {
  registered = ['claude'];
  await visit();
  registered = ['claude', 'grok'];
  const sections = await visit();
  expect(sections.Agents).toContain('The grok agent');
  expect(sections.Defaults).toContain('The grok agent');
});

test('every section keeps what it knows while Archon restarts', async () => {
  registered = ['claude'];
  const before = await visit();
  registered = null;
  const during = await visit();
  expect(during['Model Tiers']).toBe(before['Model Tiers'] ?? '');
  expect(during['Model Aliases']).toBe(before['Model Aliases'] ?? '');
  expect(during.Defaults).toBe(before.Defaults ?? '');
  expect(during.Agents).toContain('The claude agent');
  expect(during.Agents).toContain('Failed to fetch');
});
