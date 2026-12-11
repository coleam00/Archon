import { afterAll, afterEach, beforeEach, expect, test } from 'bun:test';
import { act, type ReactElement } from 'react';
import { installDom } from '../factory/test-dom.test-helpers';
import { invalidate } from '../store/cache';
import { K } from '../store/keys';
import type { ProviderModelCatalog, SafeConfig, UserAiPrefs } from '../skills';
import { AliasesPanel } from './AliasesPanel';
import { AssistantConfigPanel } from './AssistantConfigPanel';
import { ModelTiersPanel } from './ModelTiersPanel';

const { dom, mount, settle } = await installDom();

const LADDER = ['low', 'medium', 'high', 'max'];

/** The part of the install's config the panels read. */
let config: Pick<SafeConfig, 'assistant' | 'assistants' | 'tiers' | 'aliases'>;
let prefs: UserAiPrefs;
/** Listings by `${provider}:${scope}`; a missing one is a 404, as for a provider not installed. */
let catalogs: Record<string, ProviderModelCatalog>;
/** Holds every listing response until it resolves. */
let listingGate: Promise<void> | undefined;
let fetched: string[];
let patches: { path: string; body: unknown }[];
let unmount: (() => Promise<void>) | undefined;

const reads: Record<string, () => unknown> = {
  '/api/config': () => ({ config, database: 'sqlite' }),
  '/api/providers': () => ({
    providers: [
      { id: 'claude', displayName: 'Claude', effortLevels: LADDER },
      { id: 'codex', displayName: 'Codex', effortLevels: LADDER },
    ],
  }),
  '/api/auth/me/ai-prefs': () => prefs,
  '/api/auth/providers': () => ({ connections: [], agents: [] }),
};

globalThis.fetch = Object.assign(
  async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const path = String(input);
    fetched.push(path);
    if (init?.method === 'PATCH') {
      patches.push({ path, body: JSON.parse(String(init.body)) });
      return Response.json(path.startsWith('/api/config') ? { config, database: 'sqlite' } : prefs);
    }
    const listing = /^\/api\/providers\/([^/]+)\/models\?scope=(\w+)$/.exec(path);
    if (listing) {
      await listingGate;
      const catalog = catalogs[`${listing[1]}:${listing[2]}`];
      return catalog
        ? Response.json(catalog)
        : Response.json({ error: 'Provider not found' }, { status: 404 });
    }
    const read = reads[path];
    if (!read) throw new Error(`the test fetched ${path}`);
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
  fetched = [];
  patches = [];
  listingGate = undefined;
  config = {
    assistant: 'claude',
    assistants: { codex: { model: 'gpt-a', modelReasoningEffort: 'max' } },
    tiers: {
      // Stored on a provider this install no longer has: the server refuses a write naming it.
      small: { provider: 'gone', model: 'old' },
      large: { provider: 'claude', model: 'opus-x', effort: 'max' },
    },
    aliases: {
      // A stored name the form now rejects.
      legacy: { provider: 'claude', model: 'm' },
      '@fast': { provider: 'claude', model: 'opus-x' },
    },
  };
  prefs = {
    defaultProvider: 'claude',
    tiers: { large: { provider: 'codex', model: 'codex-personal' } },
    aliases: { '@mine': { provider: 'codex', model: 'codex-personal' } },
  };
  catalogs = {
    'claude:install': {
      state: 'models',
      models: [
        { id: 'opus-x', label: 'Opus X' },
        { id: 'opus-y', label: 'Opus Y', reasoningLevels: ['low', 'high'] },
        { id: 'sonnet-z', label: 'Sonnet Z' },
      ],
    },
    'claude:user': { state: 'models', models: [{ id: 'claude-personal', label: 'Personal' }] },
    'codex:install': { state: 'models', models: [{ id: 'gpt-a', label: 'GPT A' }] },
    'codex:user': {
      state: 'models',
      models: [
        { id: 'codex-personal', label: 'Personal' },
        { id: 'codex-other', label: 'Other' },
      ],
    },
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

function field(container: HTMLElement, label: string): HTMLInputElement {
  const input = container.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`);
  if (!input) throw new Error(`No ${label} field`);
  return input;
}

async function focus(container: HTMLElement, label: string): Promise<void> {
  const input = field(container, label);
  await act(async () => input.focus());
  await settle();
}

async function enter(input: HTMLInputElement | undefined, value: string): Promise<void> {
  if (!input) throw new Error('No input');
  // React tracks the value through the prototype setter; set it there so onChange fires.
  const setter = Object.getOwnPropertyDescriptor(dom.HTMLInputElement.prototype, 'value')?.set;
  await act(async () => {
    input.focus();
    setter?.call(input, value);
    input.dispatchEvent(new dom.Event('input', { bubbles: true }) as unknown as Event);
  });
  await settle();
}

const type = (container: HTMLElement, label: string, value: string): Promise<void> =>
  enter(field(container, label), value);

async function choose(container: HTMLElement, selector: string, value: string): Promise<void> {
  const select = container.querySelector<HTMLSelectElement>(selector);
  if (!select) throw new Error(`No select '${selector}'`);
  await act(async () => {
    select.value = value;
    select.dispatchEvent(new dom.Event('change', { bubbles: true }) as unknown as Event);
  });
  await settle();
}

async function click(container: HTMLElement, text: string): Promise<void> {
  const button = [...container.querySelectorAll('button')].find(b => b.textContent === text);
  if (!button) throw new Error(`No button '${text}'`);
  await act(async () => button.click());
  await settle();
}

const listings = (): string[] => fetched.filter(p => p.includes('/models?'));

test.each([
  ['Defaults', <AssistantConfigPanel />],
  ['Model Tiers', <ModelTiersPanel />],
  ['Aliases', <AliasesPanel />],
])('opening the %s panel looks up no model listing', async (_name, panel) => {
  await open(panel);
  expect(fetched.length).toBeGreaterThan(0);
  expect(listings()).toEqual([]);
});

test.each([
  [
    'Defaults install',
    <AssistantConfigPanel />,
    false,
    'Install default chat model',
    'claude:install',
    'opus-x',
  ],
  [
    'Defaults codex',
    <AssistantConfigPanel />,
    false,
    'Codex default model',
    'codex:install',
    'gpt-a',
  ],
  [
    'Defaults just me',
    <AssistantConfigPanel />,
    false,
    'Your default chat model',
    'claude:user',
    'claude-personal',
  ],
  ['Tiers install', <ModelTiersPanel />, false, 'large model', 'claude:install', 'sonnet-z'],
  ['Tiers just me', <ModelTiersPanel />, true, 'large model', 'codex:user', 'codex-other'],
  ['Aliases install', <AliasesPanel />, false, 'Model', 'claude:install', 'sonnet-z'],
  ['Aliases just me', <AliasesPanel />, true, 'Model', 'codex:user', 'codex-other'],
] as const)(
  '%s: opening the model field lists that provider and scope',
  async (_name, panel, justMe, label, listing, shown) => {
    const container = await open(panel);
    if (justMe) await click(container, 'Just me');
    await focus(container, label);
    const [provider, scope] = listing.split(':');
    expect(listings()).toEqual([`/api/providers/${provider}/models?scope=${scope}`]);
    expect(container.textContent).toContain(shown);
  }
);

test('the field searches the listing as you type and Refresh shows a new lookup', async () => {
  const container = await open(<ModelTiersPanel />);
  await type(container, 'large model', 'SONNET');
  expect(container.textContent).toContain('sonnet-z');
  expect(container.textContent).not.toContain('opus-y');

  catalogs['claude:install'] = { state: 'models', models: [{ id: 'sonnet-w', label: 'W' }] };
  await click(container, 'Refresh');
  expect(listings()).toEqual([
    '/api/providers/claude/models?scope=install',
    '/api/providers/claude/models?scope=install',
  ]);
  expect(container.textContent).toContain('sonnet-w');
  expect(container.textContent).not.toContain('sonnet-z');
});

test.each<[string, ProviderModelCatalog, string]>([
  ['an empty listing', { state: 'models', models: [] }, 'This connection lists no models.'],
  ['no connection', { state: 'not_connected' }, 'No connection for this scope.'],
  ['no discovery', { state: 'unsupported' }, 'This provider does not list its models.'],
  [
    'a failed lookup',
    { state: 'failed', reason: 'rate limited' },
    'Model lookup failed: rate limited',
  ],
])('%s says so in the dropdown', async (_name, catalog, line) => {
  catalogs['claude:install'] = catalog;
  const container = await open(<ModelTiersPanel />);
  await focus(container, 'large model');
  expect(container.textContent).toContain(line);
  for (const other of [
    'This connection lists no models.',
    'No connection for this scope.',
    'This provider does not list its models.',
    'Model lookup failed',
  ].filter(l => !line.startsWith(l))) {
    expect(container.textContent).not.toContain(other);
  }
});

test('a revoked personal credential shows as a failed lookup', async () => {
  catalogs['claude:user'] = { state: 'failed', reason: 'the stored key was revoked' };
  const container = await open(<AssistantConfigPanel />);
  await focus(container, 'Your default chat model');
  expect(container.textContent).toContain('Model lookup failed: the stored key was revoked');
});

test('a provider the server does not know shows its lookup error', async () => {
  delete catalogs['claude:install'];
  const container = await open(<ModelTiersPanel />);
  await focus(container, 'large model');
  expect(container.textContent).toContain('Model lookup failed:');
});

test.each<[string, ProviderModelCatalog, string]>([
  ['unsupported', { state: 'unsupported' }, 'This provider does not list its models.'],
  ['not connected', { state: 'not_connected' }, 'No connection for this scope.'],
  ['failed', { state: 'failed', reason: 'down' }, 'Model lookup failed: down'],
])('with discovery %s a typed model ID is saved as typed', async (_name, catalog, line) => {
  catalogs['claude:install'] = catalog;
  const container = await open(<ModelTiersPanel />);
  await focus(container, 'large model');
  expect(container.textContent).toContain(line);
  await type(container, 'large model', 'my-own-model');
  await click(container, 'Save changes');
  // Only the changed tier is sent: the stored `small` on a removed provider does not block it,
  // and a lookup that cannot say keeps the effort.
  expect(patches).toEqual([
    {
      path: '/api/config/tiers',
      body: { tiers: { large: { provider: 'claude', model: 'my-own-model', effort: 'max' } } },
    },
  ]);
});

test('the effort select offers the levels the chosen model reports', async () => {
  const container = await open(<ModelTiersPanel />);
  await type(container, 'large model', 'opus-y');
  const select = container.querySelector<HTMLSelectElement>('select[aria-label="large effort"]');
  const offered = [...(select?.options ?? [])].filter(o => !o.disabled).map(o => o.value);
  expect(offered).toEqual(['', 'low', 'high']);
  expect(select?.textContent).toContain('max (not offered by this model)');

  // Typed, not picked: the stored `max` stays on screen, and the save leaves it out.
  await click(container, 'Save changes');
  expect(patches[0]?.body).toEqual({ tiers: { large: { provider: 'claude', model: 'opus-y' } } });
});

test('picking a model clears an effort it does not offer', async () => {
  const container = await open(<ModelTiersPanel />);
  await type(container, 'large model', 'opus');
  await click(container, 'opus-yreasoning: low · high');
  const select = container.querySelector<HTMLSelectElement>('select[aria-label="large effort"]');
  expect(select?.value).toBe('');
});

test('a save while the listing is still loading waits for it before keeping an effort', async () => {
  const gate = Promise.withResolvers<void>();
  listingGate = gate.promise;
  const container = await open(<ModelTiersPanel />);
  await type(container, 'large model', 'opus-y');
  await click(container, 'Save changes');
  expect(patches).toEqual([]);
  // The editor is read-only while the save runs: an edit then would be lost when it lands.
  expect(field(container, 'large model').closest('fieldset')?.disabled).toBe(true);
  gate.resolve();
  await settle();
  expect(patches[0]?.body).toEqual({ tiers: { large: { provider: 'claude', model: 'opus-y' } } });
  expect(field(container, 'large model').closest('fieldset')?.disabled).toBe(false);
});

test('a save during a Refresh checks the effort against the refreshed listing', async () => {
  catalogs['claude:install'] = { state: 'failed', reason: 'down' };
  const container = await open(<ModelTiersPanel />);
  await focus(container, 'large model');
  expect(container.textContent).toContain('Model lookup failed: down');

  const gate = Promise.withResolvers<void>();
  listingGate = gate.promise;
  catalogs['claude:install'] = {
    state: 'models',
    models: [{ id: 'opus-y', label: 'Opus Y', reasoningLevels: ['low'] }],
  };
  await click(container, 'Refresh');
  await type(container, 'large model', 'opus-y');
  await click(container, 'Save changes');
  gate.resolve();
  await settle();
  // The cached `failed` would have kept `max`; the refresh says opus-y offers only `low`.
  expect(patches[0]?.body).toEqual({ tiers: { large: { provider: 'claude', model: 'opus-y' } } });
});

test('after a Refresh fails, the picker and the save agree about an effort', async () => {
  catalogs['claude:install'] = {
    state: 'models',
    models: [{ id: 'opus-y', label: 'Opus Y', reasoningLevels: ['low'] }],
  };
  const container = await open(<ModelTiersPanel />);
  await type(container, 'large model', 'opus-y');
  const select = (): HTMLSelectElement | null =>
    container.querySelector<HTMLSelectElement>('select[aria-label="large effort"]');
  expect(select()?.textContent).toContain('max (not offered by this model)');

  delete catalogs['claude:install']; // the Refresh answers an HTTP error
  await click(container, 'Refresh');
  expect(container.textContent).toContain('Model lookup failed:');
  // The failed lookup cannot say, so neither the picker nor the save holds the old listing to it.
  expect(select()?.textContent).not.toContain('not offered');
  await click(container, 'Save changes');
  expect(patches[0]?.body).toEqual({
    tiers: { large: { provider: 'claude', model: 'opus-y', effort: 'max' } },
  });
});

test('an alias moved to another provider is saved without a level that provider’s model lacks', async () => {
  config.aliases = { '@fast': { provider: 'claude', model: 'shared', effort: 'max' } };
  catalogs['codex:install'] = {
    state: 'models',
    models: [{ id: 'shared', label: 'Shared', reasoningLevels: ['low'] }],
  };
  const container = await open(<AliasesPanel />);
  // No field is opened: the save looks the new provider's listing up itself.
  await choose(container, 'select[aria-label="Provider"]', 'codex');
  await click(container, 'Save changes');
  expect(listings()).toEqual(['/api/providers/codex/models?scope=install']);
  expect(patches[0]?.body).toEqual({
    aliases: { '@fast': { provider: 'codex', model: 'shared' } },
  });
});

test('a personal tier is checked against the personal listing, not the install one', async () => {
  prefs.tiers = { large: { provider: 'codex', model: 'codex-personal', effort: 'max' } };
  catalogs['codex:install'] = {
    state: 'models',
    models: [{ id: 'codex-narrow', label: 'Narrow', reasoningLevels: ['max'] }],
  };
  catalogs['codex:user'] = {
    state: 'models',
    models: [{ id: 'codex-narrow', label: 'Narrow', reasoningLevels: ['low'] }],
  };
  const container = await open(<ModelTiersPanel />);
  await click(container, 'Just me');
  await type(container, 'large model', 'codex-narrow');
  await click(container, 'Save changes');
  expect(patches).toEqual([
    {
      path: '/api/auth/me/ai-prefs/tiers',
      body: { tiers: { large: { provider: 'codex', model: 'codex-narrow' } } },
    },
  ]);
});

test('a Defaults Codex model change clears a stored level the new model does not offer', async () => {
  catalogs['codex:install'] = {
    state: 'models',
    models: [{ id: 'gpt-b', label: 'GPT B', reasoningLevels: ['low'] }],
  };
  const container = await open(<AssistantConfigPanel />);
  await type(container, 'Codex default model', 'gpt-b');
  await click(container, 'Save changes');
  // `null` removes the stored `max` (an omitted field would keep it).
  expect(patches[0]?.body).toEqual({
    assistant: 'claude',
    assistants: { codex: { model: 'gpt-b', modelReasoningEffort: null } },
  });
});

test('with Codex discovery down, saving another default keeps the Codex model and effort', async () => {
  catalogs['codex:install'] = { state: 'failed', reason: 'down' };
  const container = await open(<AssistantConfigPanel />);
  await focus(container, 'Codex default model');
  expect(container.textContent).toContain('Model lookup failed: down');
  await type(container, 'Install default chat model', 'opus-x');
  await click(container, 'Save changes');
  expect(patches[0]?.body).toEqual({
    assistant: 'claude',
    assistants: {
      claude: { model: 'opus-x' },
      codex: { model: 'gpt-a', modelReasoningEffort: 'max' },
    },
  });
});

test('an alias save sends only the changed alias, past a stored name the form rejects', async () => {
  catalogs['claude:install'] = { state: 'failed', reason: 'down' };
  const container = await open(<AliasesPanel />);
  const models = container.querySelectorAll<HTMLInputElement>('input[aria-label="Model"]');
  // Rows sort by name: `@fast` is first.
  expect(models[0]?.value).toBe('opus-x');
  await enter(models[0], 'sonnet-z');
  await click(container, 'Save changes');
  expect(patches).toEqual([
    {
      path: '/api/config/aliases',
      body: { aliases: { '@fast': { provider: 'claude', model: 'sonnet-z' } } },
    },
  ]);
});

test('a changed alias with a name the form rejects is refused before any write', async () => {
  const container = await open(<AliasesPanel />);
  const names = container.querySelectorAll<HTMLInputElement>('input[aria-label="Alias name"]');
  await enter(names[0], 'fast');
  await click(container, 'Save changes');
  expect(patches).toEqual([]);
  expect(container.textContent).toContain("Alias name 'fast' must be '@' followed by a name");
});

test('connecting or removing a credential refetches the listing an open field shows', async () => {
  const container = await open(<ModelTiersPanel />);
  await focus(container, 'large model');
  // The field's value (opus-x) is its search query, so the new model must match it.
  catalogs['claude:install'] = { state: 'models', models: [{ id: 'opus-x-new', label: 'New' }] };
  // What the connect, disconnect and subscription login handlers invalidate.
  await act(async () => invalidate(K.providerConnections));
  await settle();
  expect(container.textContent).toContain('opus-x-new');
});

test.each([
  ['a tier', <ModelTiersPanel />, 'large model'],
  ['the personal default', <AssistantConfigPanel />, 'Your default chat model'],
] as const)('leaving the page after editing %s writes nothing', async (_name, panel, label) => {
  const container = await open(panel);
  await type(container, label, 'sonnet-z');
  await unmount?.();
  unmount = undefined;
  expect(patches).toEqual([]);
});
