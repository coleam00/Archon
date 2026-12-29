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
/** Holds every PATCH response until it resolves. */
let patchGate: Promise<void> | undefined;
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
  '/api/operator/whoami': () => ({
    by: { declared: 'op' },
    byProof: 'declared',
    role: 'operator',
    mayAdmin: true,
  }),
  '/api/auth/providers': () => ({
    available: [],
    subscriptionAvailable: [],
    agents: [],
  }),
};

globalThis.fetch = Object.assign(
  async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const path = String(input);
    fetched.push(path);
    if (init?.method === 'PATCH') {
      patches.push({ path, body: JSON.parse(String(init.body)) });
      await patchGate;
      return Response.json(path.startsWith('/api/config') ? { config, database: 'sqlite' } : prefs);
    }
    const listing = /^\/api\/providers\/([^/]+)\/models\?scope=(\w+)(&fresh=true)?$/.exec(path);
    if (listing) {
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
  patchGate = undefined;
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
        {
          id: 'opus-y',
          label: 'Opus Y',
          reasoningLevels: ['low', 'high'],
          effortLevels: ['low', 'high'],
        },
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

test('the field searches the listing as you type and Refresh asks the provider again', async () => {
  const container = await open(<ModelTiersPanel />);
  await type(container, 'large model', 'SONNET');
  expect(container.textContent).toContain('sonnet-z');
  expect(container.textContent).not.toContain('opus-y');

  catalogs['claude:install'] = { state: 'models', models: [{ id: 'sonnet-w', label: 'W' }] };
  await click(container, 'Refresh');
  expect(listings()).toEqual([
    '/api/providers/claude/models?scope=install',
    '/api/providers/claude/models?scope=install&fresh=true',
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
});

test('picking a model clears an effort it does not offer', async () => {
  const container = await open(<ModelTiersPanel />);
  await type(container, 'large model', 'opus');
  await click(container, 'opus-yreasoning: low · high');
  const select = container.querySelector<HTMLSelectElement>('select[aria-label="large effort"]');
  expect(select?.value).toBe('');
});

test('picking a model keeps an effort it offers', async () => {
  config.tiers = {
    ...config.tiers,
    large: { provider: 'claude', model: 'opus-x', effort: 'high' },
  };
  const container = await open(<ModelTiersPanel />);
  await type(container, 'large model', 'opus');
  await click(container, 'opus-yreasoning: low · high');
  const select = container.querySelector<HTMLSelectElement>('select[aria-label="large effort"]');
  expect(select?.value).toBe('high');
});

test('the editor is read-only while a save runs', async () => {
  const gate = Promise.withResolvers<void>();
  patchGate = gate.promise;
  const container = await open(<ModelTiersPanel />);
  await type(container, 'large model', 'opus-y');
  await click(container, 'Save changes');
  // An edit made now would be lost when the stored values load again.
  expect(field(container, 'large model').closest('fieldset:disabled')).not.toBeNull();
  gate.resolve();
  await settle();
  expect(field(container, 'large model').closest('fieldset:disabled')).toBeNull();
});

test('after a Refresh fails, the picker stops holding the model to the old listing', async () => {
  catalogs['claude:install'] = {
    state: 'models',
    models: [{ id: 'opus-y', label: 'Opus Y', reasoningLevels: ['low'], effortLevels: ['low'] }],
  };
  const container = await open(<ModelTiersPanel />);
  await type(container, 'large model', 'opus-y');
  const select = (): HTMLSelectElement | null =>
    container.querySelector<HTMLSelectElement>('select[aria-label="large effort"]');
  expect(select()?.textContent).toContain('max (not offered by this model)');

  delete catalogs['claude:install']; // the Refresh answers an HTTP error
  await click(container, 'Refresh');
  expect(container.textContent).toContain('Model lookup failed:');
  expect(select()?.textContent).not.toContain('not offered');
});

test('a save sends what the operator edited: a renamed alias keeps its effort and nothing is looked up', async () => {
  config.aliases = { '@fast': { provider: 'claude', model: 'opus-x', effort: 'max' } };
  catalogs['claude:install'] = { state: 'failed', reason: 'down' };
  const container = await open(<AliasesPanel />);
  const names = container.querySelectorAll<HTMLInputElement>('input[aria-label="Alias name"]');
  await enter(names[0], '@renamed');
  await click(container, 'Save changes');
  expect(listings()).toEqual([]);
  expect(patches[0]?.body).toEqual({
    aliases: { '@fast': null, '@renamed': { provider: 'claude', model: 'opus-x', effort: 'max' } },
  });
});

test.each(['Codex default model', 'Install default chat model'])(
  'picking from %s a Codex model that drops the stored level clears it on disk',
  async label => {
    // Both pickers edit the same install Codex model, so the same pick saves the same effort.
    config.assistant = 'codex';
    catalogs['codex:install'] = {
      state: 'models',
      models: [{ id: 'gpt-b', label: 'GPT B', reasoningLevels: ['low'], effortLevels: ['low'] }],
    };
    const container = await open(<AssistantConfigPanel />);
    await type(container, label, 'gpt-b');
    await click(container, 'gpt-breasoning: low');
    await click(container, 'Save changes');
    // `null` removes the stored `max` (an omitted field would keep it).
    expect(patches[0]?.body).toEqual({
      assistant: 'codex',
      assistants: { codex: { model: 'gpt-b', modelReasoningEffort: null } },
    });
  }
);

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
