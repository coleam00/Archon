import { afterEach, expect, test } from 'bun:test';
import { act, useState } from 'react';
import { installDom } from '../factory/test-dom.test-helpers';
import type { CatalogModel } from '../lib/model-options';
import type {
  ProviderKeyList,
  ProviderModelCatalog,
  SettingsScope,
  TierEntry,
  UpdateAssistantConfigBody,
} from '../skills';
import { invalidate, set } from '../store/cache';
import { K } from '../store/keys';

const { dom, mount, settle } = await installDom();
const { ModelEffortSelect, ModelPickerField } = await import('./ModelPickerField');
const { ModelTiersPanel } = await import('./ModelTiersPanel');
const { AliasesPanel } = await import('./AliasesPanel');
const { AssistantConfigPanel } = await import('./AssistantConfigPanel');
const { deleteProviderKey } = await import('../skills/providerKeys');
const { effortOptionsForAgent } = await import('../lib/model-options');

let unmount: (() => Promise<void>) | undefined;
afterEach(async () => {
  await unmount?.();
  invalidate(K.providerModelCatalogs('install'), { discardData: true });
  invalidate(K.providerModelCatalogs('user'), { discardData: true });
  for (const key of [K.config, K.providers, K.providerConnections, K.userAiPrefs]) invalidate(key);
});

function mockFetch(
  handler: (url: string, init: RequestInit | undefined) => Promise<Response> | Response
): string[] {
  const requests: string[] = [];
  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      requests.push(url);
      return handler(url, init);
    },
    { preconnect: globalThis.fetch.preconnect }
  );
  return requests;
}

function catalog(models: CatalogModel[], credentialScope: SettingsScope = 'install'): Response {
  return Response.json(runtimeCatalog(models, credentialScope));
}

function runtimeCatalog(
  models: CatalogModel[],
  credentialScope: SettingsScope = 'install'
): ProviderModelCatalog {
  return { status: 'ready', source: 'runtime', credentialScope, models };
}

function Picker({ scope = 'install', label = 'Model' }: { scope?: SettingsScope; label?: string }) {
  const [model, setModel] = useState('custom/model');
  const [effort, setEffort] = useState('high');
  return (
    <ModelPickerField
      agentId="codex"
      scope={scope}
      value={model}
      onChange={setModel}
      ariaLabel={label}
      renderEffort={modelLevels => (
        <ModelEffortSelect
          options={
            effortOptionsForAgent(
              'codex',
              [{ id: 'codex', effortLevels: ['low', 'high'] }],
              modelLevels
            ) ?? []
          }
          value={effort}
          onChange={setEffort}
          ariaLabel="Effort"
        />
      )}
    />
  );
}

function input(root: HTMLElement, name = 'Model'): HTMLInputElement {
  const field = root.querySelector<HTMLInputElement>(`input[aria-label="${name}"]`);
  if (field === null) throw new Error(`Missing model field ${name}`);
  return field;
}

function button(root: HTMLElement, label: string): HTMLButtonElement {
  const action = [...root.querySelectorAll('button')].find(node => node.textContent === label);
  if (!action) throw new Error(`Missing button ${label}`);
  return action;
}

function select(root: HTMLElement, name: string): HTMLSelectElement {
  const field = root.querySelector<HTMLSelectElement>(`select[aria-label="${name}"]`);
  if (field === null) throw new Error(`Missing select ${name}`);
  return field;
}

async function changeSelect(root: HTMLElement, name: string, value: string): Promise<void> {
  const field = select(root, name);
  await act(async () => {
    field.value = value;
    field.dispatchEvent(new dom.Event('change', { bubbles: true }) as unknown as Event);
  });
}

async function enterText(field: HTMLInputElement, value: string): Promise<void> {
  const setValue = Object.getOwnPropertyDescriptor(dom.HTMLInputElement.prototype, 'value')?.set;
  if (setValue === undefined) throw new Error('Missing input value setter');
  await act(async () => {
    setValue.call(field, value);
    field.dispatchEvent(new dom.Event('input', { bubbles: true }) as unknown as Event);
  });
}

async function open(field: HTMLInputElement): Promise<void> {
  await act(async () => field.focus());
  await settle();
}

async function press(field: HTMLElement, key: string): Promise<void> {
  await act(async () => {
    field.dispatchEvent(
      new dom.KeyboardEvent('keydown', { key, bubbles: true }) as unknown as Event
    );
  });
}

test('loads on demand, selects a model by keyboard and reuses the catalog when reopened', async () => {
  const requests = mockFetch(() =>
    catalog([{ id: 'new-model', label: 'New model', effortLevels: ['low'] }])
  );
  const tree = await mount(<Picker />);
  unmount = tree.unmount;
  const field = input(tree.container);
  expect(requests).toEqual([]);

  await open(field);
  expect(requests).toEqual(['/api/providers/codex/model-catalog?scope=install']);
  expect(field.value).toBe('custom/model');
  expect(tree.container.querySelector('[role="option"]')?.textContent).toContain('New model');

  await press(field, 'ArrowDown');
  expect(field.getAttribute('aria-activedescendant')).toBe(
    tree.container.querySelector('[role="option"]')?.id ?? null
  );
  await press(field, 'Enter');
  expect(field.value).toBe('new-model');
  expect(field.getAttribute('aria-expanded')).toBe('false');
  const effort = tree.container.querySelector<HTMLSelectElement>('select[aria-label="Effort"]');
  expect(effort?.value).toBe('high');
  expect([...(effort?.options ?? [])].map(option => [option.value, option.disabled])).toEqual([
    ['', false],
    ['high', true],
    ['low', false],
  ]);
  await act(async () => field.click());
  expect(requests).toHaveLength(1);
});

test.each(['hidden', 'moved'] as const)(
  'Enter respects the highlighted Pi model when a late connection update leaves it %s',
  async change => {
    seedSettings();
    invalidate(K.providerConnections);
    set(K.providers, [{ id: 'pi', displayName: 'Pi' }]);
    const saved = { provider: 'pi', model: 'custom/model' };
    set(K.userAiPrefs, { tiers: { small: saved } });
    const connections = Promise.withResolvers<Response>();
    const providers = ['first', 'second'];
    const models = providers.map(provider => ({
      id: `${provider}/model`,
      details: {
        provider,
        modelId: 'model',
        cost: { input: 0, output: 0 },
        contextWindow: 1000,
        reasoning: true,
      },
    }));
    mockFetch(url => {
      if (url === '/api/auth/providers') return connections.promise;
      if (url === '/api/providers/pi/model-catalog?scope=user') {
        return Response.json({
          status: 'ready',
          source: 'catalog',
          credentialScope: 'install',
          models,
        } satisfies ProviderModelCatalog);
      }
      throw new Error(`Unexpected request ${url}`);
    });
    const tree = await mount(<ModelTiersPanel />);
    unmount = tree.unmount;
    await act(async () => button(tree.container, 'Just me').click());
    const field = input(tree.container, 'small model');
    await open(field);
    await press(field, 'ArrowDown');
    if (change === 'moved') await press(field, 'ArrowDown');
    const activeOption = () =>
      document.getElementById(field.getAttribute('aria-activedescendant') ?? '');
    expect(activeOption()?.textContent).toContain(
      change === 'moved' ? 'second/model' : 'first/model'
    );
    connections.resolve(
      Response.json({
        enabled: true,
        connections: [],
        available: [],
        subscriptionAvailable: [],
        agents: [
          {
            id: 'pi',
            displayName: 'Pi',
            catalog: 'static',
            ready: true,
            credentials: providers.map(vendor => ({
              vendor,
              displayName: vendor,
              kinds: ['api_key'],
              connected: null,
              connectionConsumed: false,
              subscriptionAvailable: false,
              installEnv: vendor === 'second',
              usable: vendor === 'second',
            })),
          },
        ],
      } satisfies ProviderKeyList)
    );
    await settle();
    expect(tree.container.querySelectorAll('[role="option"]')).toHaveLength(1);
    if (change === 'hidden') {
      expect(field.hasAttribute('aria-activedescendant')).toBe(false);
      await press(field, 'Enter');
      expect(field.value).toBe(saved.model);
      await act(async () => button(tree.container, 'Show all backends').click());
      expect(field.hasAttribute('aria-activedescendant')).toBe(false);
      await press(field, 'ArrowUp');
    }
    expect(activeOption()?.textContent).toContain('second/model');
    await press(field, 'Enter');
    expect(field.value).toBe('second/model');
  }
);

test('keeps install and personal scopes separate', async () => {
  const requests = mockFetch(url =>
    url.endsWith('scope=user')
      ? catalog([{ id: 'personal-model' }], 'user')
      : catalog([{ id: 'shared-model' }])
  );
  const tree = await mount(
    <>
      <Picker label="Shared" />
      <Picker label="Personal" scope="user" />
    </>
  );
  unmount = tree.unmount;
  await open(input(tree.container, 'Shared'));
  expect(tree.container.textContent).toContain('shared-model');
  expect(tree.container.querySelector('[role="status"]')?.textContent).toBe('Install connection');
  await open(input(tree.container, 'Personal'));
  expect(tree.container.textContent).toContain('personal-model');
  expect(tree.container.querySelector('[role="status"]')?.textContent).toBe('Your connection');
  expect(tree.container.textContent).not.toContain('shared-model');
  expect(requests).toEqual([
    '/api/providers/codex/model-catalog?scope=install',
    '/api/providers/codex/model-catalog?scope=user',
  ]);
});

const catalogCases: {
  result: ProviderModelCatalog;
  message: string;
  action?: 'Refresh models' | 'Retry';
}[] = [
  {
    result: {
      status: 'ready',
      source: 'catalog',
      credentialScope: 'install',
      models: [{ id: 'static-model' }],
    },
    message: 'Provider catalog',
    action: 'Refresh models',
  },
  {
    result: { status: 'ready', source: 'catalog', credentialScope: 'install', models: [] },
    message: 'Provider catalog returned no models. You can enter a model ID.',
    action: 'Refresh models',
  },
  {
    result: runtimeCatalog([], 'user'),
    message: 'Your connection returned no models. You can enter a model ID.',
    action: 'Refresh models',
  },
  { result: { status: 'not_connected' }, message: 'No credential connected', action: 'Retry' },
  {
    result: { status: 'unavailable', reason: 'query_failed' },
    message: 'Check the provider connection',
    action: 'Retry',
  },
  {
    result: { status: 'unavailable', reason: 'timeout' },
    message: 'timed out',
    action: 'Retry',
  },
  { result: { status: 'unsupported' }, message: 'does not list models' },
];

test.each(catalogCases)(
  'catalog reports $message with the matching recovery action',
  async ({ result, message, action }) => {
    mockFetch(() => Response.json(result));
    const tree = await mount(<Picker />);
    unmount = tree.unmount;
    const field = input(tree.container);
    await open(field);
    expect(tree.container.querySelector('[role="status"]')?.textContent).toContain(message);
    expect(
      [...tree.container.querySelectorAll('button:not([role="option"])')].map(
        node => node.textContent
      )
    ).toEqual(action ? [action] : []);
    expect(field.disabled).toBe(false);
  }
);

test('credential changes discard a response from the previous connection', async () => {
  const previous = Promise.withResolvers<Response>();
  let modelReads = 0;
  mockFetch(url => {
    if (url.startsWith('/api/auth/providers/')) return Response.json({});
    modelReads++;
    return modelReads === 1 ? previous.promise : catalog([{ id: 'current-model' }], 'user');
  });
  const tree = await mount(<Picker scope="user" />);
  unmount = tree.unmount;
  const field = input(tree.container);
  await open(field);
  expect(tree.container.textContent).toContain('Loading models');

  await act(async () => {
    await deleteProviderKey('openai');
  });
  await settle();
  expect(tree.container.textContent).toContain('current-model');
  previous.resolve(catalog([{ id: 'previous-model' }], 'user'));
  await settle();
  expect(tree.container.textContent).not.toContain('previous-model');
  expect(field.value).toBe('custom/model');
});

test('selecting a model with the mouse returns focus from a popup action to the input', async () => {
  mockFetch(() => catalog([{ id: 'selected-model' }]));
  const tree = await mount(<Picker />);
  unmount = tree.unmount;
  const field = input(tree.container);
  await open(field);
  const action = button(tree.container, 'Refresh models');
  await act(async () => action.focus());
  const option = button(tree.container, 'selected-model');
  await act(async () => {
    option.dispatchEvent(
      new dom.MouseEvent('mousedown', { bubbles: true, cancelable: true }) as unknown as Event
    );
    option.click();
  });
  expect(field.value).toBe('selected-model');
  expect(field.getAttribute('aria-expanded')).toBe('false');
  expect(document.activeElement).toBe(field);
});

test.each(['Refresh models', 'Retry'])(
  'Escape closes the popup and returns focus from %s',
  async label => {
    const requests = mockFetch(() =>
      label === 'Retry'
        ? Response.json({ status: 'unavailable', reason: 'query_failed' })
        : catalog([{ id: 'selectable-model' }])
    );
    const tree = await mount(<Picker />);
    unmount = tree.unmount;
    const field = input(tree.container);
    await open(field);
    const action = button(tree.container, label);
    await act(async () => action.focus());
    await press(action, 'Escape');
    expect(document.activeElement).toBe(field);
    expect(field.getAttribute('aria-expanded')).toBe('false');
    expect(tree.container.querySelector('[role="listbox"]')).toBeNull();
    expect(field.value).toBe('custom/model');
    await press(field, 'ArrowDown');
    expect(field.getAttribute('aria-expanded')).toBe('true');
    expect(requests).toHaveLength(1);
  }
);

test.each(['Refresh models', 'Retry'])(
  '%s keeps focus in the combobox while loading',
  async label => {
    const reloaded = Promise.withResolvers<Response>();
    const first =
      label === 'Refresh models'
        ? catalog([{ id: 'previous-model' }])
        : Response.json({ status: 'unavailable', reason: 'query_failed' });
    let reads = 0;
    mockFetch(() => (++reads === 1 ? first : reloaded.promise));

    const tree = await mount(<Picker />);
    unmount = tree.unmount;
    const field = input(tree.container);
    await open(field);
    const action = button(tree.container, label);
    await act(async () => action.focus());
    expect(document.activeElement).toBe(action);

    await act(async () => action.click());
    expect(document.activeElement).toBe(field);
    expect(tree.container.textContent).toContain('Loading models');
    reloaded.resolve(catalog([{ id: 'new-model' }]));
    await settle();

    expect(document.activeElement).toBe(field);
    await press(field, 'ArrowDown');
    await press(field, 'Enter');
    expect(field.value).toBe('new-model');
  }
);

const previous = { provider: 'codex', model: 'previous-model' };

function applyBindingPatch(
  saved: Record<string, TierEntry>,
  patch: Record<string, TierEntry | null>
): void {
  for (const [key, value] of Object.entries(patch)) {
    if (value === null) delete saved[key];
    else saved[key] = value;
  }
}

function seedSettings(): void {
  set(K.config, { config: { tiers: { small: previous }, aliases: { '@test': previous } } });
  set(K.providers, [
    { id: 'codex', displayName: 'Codex' },
    { id: 'claude', displayName: 'Claude' },
  ]);
  set(K.userAiPrefs, {});
  set(K.providerConnections, { agents: [] });
}

test('Defaults searches the catalog, saves only on request, and clears incompatible Codex effort', async () => {
  seedSettings();
  set(K.providers, [{ id: 'codex', displayName: 'Codex', effortLevels: ['low', 'high'] }]);
  let codex: Record<string, unknown> = { model: 'old-model', modelReasoningEffort: 'high' };
  const config = () => ({ config: { assistant: 'codex', assistants: { codex } } });
  set(K.config, config());
  const writes: unknown[] = [];
  const requests = mockFetch((url, init) => {
    if (url.includes('model-catalog')) {
      return catalog([
        { id: 'old-model', label: 'Old model', effortLevels: ['high'] },
        { id: 'new-model', label: 'Needle model', effortLevels: ['low'] },
      ]);
    }
    if (init?.method === 'PATCH' && typeof init.body === 'string') {
      const update = JSON.parse(init.body) as { assistants: { codex: Record<string, unknown> } };
      writes.push(update);
      codex = { ...codex, ...update.assistants.codex };
      if (codex.modelReasoningEffort === null) delete codex.modelReasoningEffort;
    }
    return Response.json(config());
  });
  const tree = await mount(<AssistantConfigPanel />);
  unmount = tree.unmount;
  const field = input(tree.container, 'Codex default model');
  const save = button(tree.container, 'Save changes');

  expect(requests).toEqual([]);
  await open(field);
  expect(tree.container.querySelectorAll('[role="option"]')).toHaveLength(2);
  await enterText(field, 'needle');
  const matched = tree.container.querySelectorAll('[role="option"]');
  expect(matched).toHaveLength(1);
  expect(matched[0]?.textContent).toContain('Needle model');
  await press(field, 'ArrowDown');
  await press(field, 'Enter');
  expect(field.value).toBe('new-model');
  expect(
    [...select(tree.container, 'Codex effort').options].map(option => [
      option.value,
      option.disabled,
    ])
  ).toEqual([
    ['', false],
    ['high', true],
    ['low', false],
  ]);
  expect(writes).toEqual([]);

  await act(async () => save.click());
  expect(tree.container.querySelector('[role="alert"]')?.textContent).toContain(
    'does not support high'
  );
  expect(writes).toEqual([]);
  await changeSelect(tree.container, 'Codex effort', '');
  await act(async () => save.click());
  await settle();
  expect(writes).toEqual([
    {
      assistants: { codex: { model: 'new-model', modelReasoningEffort: null } },
      expectedCodex: { model: 'old-model', modelReasoningEffort: 'high' },
    },
  ]);
  expect(select(tree.container, 'Codex effort').value).toBe('');

  await enterText(field, 'custom/manual-model');
  await changeSelect(tree.container, 'Codex effort', 'high');
  expect(writes).toHaveLength(1);
  await act(async () => save.click());
  expect(writes[1]).toEqual({
    assistants: { codex: { model: 'custom/manual-model', modelReasoningEffort: 'high' } },
    expectedCodex: { model: 'new-model', modelReasoningEffort: null },
  });
});

test('Defaults lets the operator reload a conflicting Codex edit before saving again', async () => {
  seedSettings();
  set(K.providers, [{ id: 'codex', displayName: 'Codex', effortLevels: ['low', 'high'] }]);
  const previous = { model: 'both', modelReasoningEffort: 'low' };
  let stored: Record<string, unknown> = { model: 'low-only', modelReasoningEffort: 'low' };
  const config = (codex: Record<string, unknown>) => ({
    config: { assistant: 'codex', assistants: { codex } },
  });
  set(K.config, config(previous));
  set(
    K.providerModelCatalog('codex', 'install'),
    runtimeCatalog([
      { id: 'both', effortLevels: ['low', 'high'] },
      { id: 'low-only', effortLevels: ['low'] },
    ])
  );
  const conflictResponse = Promise.withResolvers<Response>();
  const attempts: unknown[] = [];
  let reloads = 0;
  const requests = mockFetch((url, init) => {
    if (
      url === '/api/config/assistants' &&
      init?.method === 'PATCH' &&
      typeof init.body === 'string'
    ) {
      const update = JSON.parse(init.body) as UpdateAssistantConfigBody;
      attempts.push(update);
      if (
        update.expectedCodex &&
        (update.expectedCodex.model !== stored.model ||
          update.expectedCodex.modelReasoningEffort !== stored.modelReasoningEffort)
      )
        return conflictResponse.promise;
      stored = { ...stored, ...update.assistants?.codex };
      if (stored.modelReasoningEffort === null) delete stored.modelReasoningEffort;
      return Response.json(config(stored));
    }
    if (url === '/api/config') {
      if (++reloads === 1)
        return Response.json({ error: 'Could not read settings.' }, { status: 503 });
      return Response.json(config(stored));
    }
    throw new Error(`Unexpected request: ${url}`);
  });

  const tree = await mount(<AssistantConfigPanel />);
  unmount = tree.unmount;
  const model = input(tree.container, 'Codex default model');
  const effort = select(tree.container, 'Codex effort');
  const save = button(tree.container, 'Save changes');
  await changeSelect(tree.container, 'Codex effort', 'high');
  await act(async () => save.click());
  expect(attempts).toEqual([
    { assistants: { codex: { modelReasoningEffort: 'high' } }, expectedCodex: previous },
  ]);
  // A sibling panel can refresh the shared config before the rejected PATCH returns.
  await act(async () => set(K.config, config(stored)));
  expect(model.value).toBe('both');
  expect(effort.value).toBe('high');
  conflictResponse.resolve(
    Response.json({ error: 'Codex defaults have changed.' }, { status: 409 })
  );
  await settle();
  expect(tree.container.querySelector('[role="alert"]')?.textContent).toContain(
    'Codex defaults have changed'
  );
  expect(model.value).toBe('both');
  expect(effort.value).toBe('high');
  expect(save.disabled).toBe(true);
  expect(requests).toEqual(['/api/config/assistants']);

  const reload = button(tree.container, 'Discard draft and reload Defaults');
  await act(async () => reload.click());
  expect(tree.container.querySelector('[role="alert"]')?.textContent).toContain(
    'Could not read settings'
  );
  expect(effort.value).toBe('high');
  await act(async () => reload.click());
  expect(model.value).toBe('low-only');
  expect(effort.value).toBe('low');
  expect(tree.container.querySelector('[role="alert"]')).toBeNull();
  expect(attempts).toHaveLength(1);
  expect(save.disabled).toBe(true);

  await changeSelect(tree.container, 'Codex effort', '');
  await act(async () => save.click());
  expect(attempts).toHaveLength(2);
  expect(attempts[1]).toEqual({
    assistants: { codex: { modelReasoningEffort: null } },
    expectedCodex: { model: 'low-only', modelReasoningEffort: 'low' },
  });
  expect(effort.value).toBe('');
});

test.each(['example/plain', 'example / plain'])(
  'Pi checks the catalog levels for %s and preserves the typed ID on save',
  async typedId => {
    seedSettings();
    const small = { provider: 'pi', model: 'example/plain' };
    set(K.providers, [{ id: 'pi', displayName: 'Pi', effortLevels: ['low', 'high'] }]);
    const tiers: Record<string, TierEntry> = { small: { ...small, model: 'example/previous' } };
    set(K.config, { config: { tiers: { ...tiers } } });
    const writes: unknown[] = [];
    mockFetch((url, init) => {
      if (url === '/api/providers/pi/model-catalog?scope=install') {
        return Response.json({
          status: 'ready',
          source: 'catalog',
          credentialScope: 'install',
          models: [{ id: small.model, effortLevels: [] }],
        } satisfies ProviderModelCatalog);
      }
      if (
        url === '/api/config/tiers' &&
        init?.method === 'PATCH' &&
        typeof init.body === 'string'
      ) {
        const update = JSON.parse(init.body) as { tiers: Record<string, TierEntry | null> };
        writes.push(update);
        applyBindingPatch(tiers, update.tiers);
      } else if (url !== '/api/config') {
        throw new Error(`Unexpected request: ${url}`);
      }
      return Response.json({ config: { tiers } });
    });

    const tree = await mount(<ModelTiersPanel />);
    unmount = tree.unmount;
    await changeSelect(tree.container, 'small effort', 'high');
    const field = input(tree.container, 'small model');
    await enterText(field, typedId);
    const effort = select(tree.container, 'small effort');
    expect(effort.value).toBe('high');
    expect(
      [...effort.options].filter(option => !option.disabled).map(option => option.value)
    ).toEqual(['']);
    const save = button(tree.container, 'Save changes');
    await act(async () => save.click());
    expect(tree.container.querySelector('[role="alert"]')?.textContent).toContain(
      `Model ${typedId} does not support high effort`
    );
    expect(writes).toEqual([]);

    await changeSelect(tree.container, 'small effort', '');
    await act(async () => save.click());
    expect(writes).toEqual([{ tiers: { small: { provider: 'pi', model: typedId } } }]);
    expect(field.value).toBe(typedId);
    expect(save.disabled).toBe(true);

    const manual = 'example / custom-manual';
    await enterText(field, manual);
    await changeSelect(tree.container, 'small effort', 'high');
    await act(async () => save.click());
    expect(writes).toHaveLength(2);
    expect(writes[1]).toEqual({
      tiers: { small: { provider: 'pi', model: manual, effort: 'high' } },
    });
  }
);

test.each([
  ['Defaults', 'Codex effort', 'install', '/api/config/assistants'],
  ['Tiers', 'small effort', 'install', '/api/config/tiers'],
  ['Aliases', 'Effort', 'user', '/api/auth/me/ai-prefs/aliases'],
] as const)(
  '%s waits for model-specific effort validation before sending its PATCH',
  async (panel, label, scope, endpoint) => {
    seedSettings();
    set(K.providers, [{ id: 'codex', displayName: 'Codex', effortLevels: ['low', 'high'] }]);
    const config = {
      config: {
        assistant: 'codex',
        assistants: { codex: { model: previous.model } },
        tiers: { small: previous },
      },
    };
    const prefs = { aliases: { '@personal': previous } };
    set(K.config, structuredClone(config));
    set(K.userAiPrefs, structuredClone(prefs));
    set(
      K.providerModelCatalog('codex', scope === 'user' ? 'install' : 'user'),
      runtimeCatalog([{ id: previous.model, effortLevels: ['high'] }])
    );
    const pending = Promise.withResolvers<Response>();
    const writes: unknown[] = [];
    const catalogUrl = `/api/providers/codex/model-catalog?scope=${scope}`;
    const requests = mockFetch((url, init) => {
      if (url === catalogUrl) return pending.promise;
      if (url === endpoint && init?.method === 'PATCH' && typeof init.body === 'string') {
        const body = JSON.parse(init.body) as {
          aliases?: Record<string, TierEntry | null>;
          tiers?: Record<string, TierEntry | null>;
          assistants?: { codex: Record<string, unknown> };
        };
        writes.push(body);
        if (body.aliases) applyBindingPatch(prefs.aliases, body.aliases);
        if (body.tiers) applyBindingPatch(config.config.tiers, body.tiers);
        if (body.assistants) Object.assign(config.config.assistants.codex, body.assistants.codex);
      }
      return Response.json(scope === 'user' ? prefs : config);
    });

    const tree = await mount(
      panel === 'Defaults' ? (
        <AssistantConfigPanel />
      ) : panel === 'Tiers' ? (
        <ModelTiersPanel />
      ) : (
        <AliasesPanel />
      )
    );
    unmount = tree.unmount;
    if (scope === 'user') await act(async () => button(tree.container, 'Just me').click());
    // Defaults can be typed while its lookup is in flight. Tiers and Aliases start cold:
    // the operator edits only the effort and never opens the model picker.
    if (panel === 'Defaults')
      await enterText(input(tree.container, 'Codex default model'), 'typed-model');
    await changeSelect(tree.container, label, 'high');
    const save = button(tree.container, 'Save changes');
    await act(async () => save.click());
    expect(requests).toEqual([catalogUrl]);
    expect(writes).toEqual([]);
    expect(save.disabled).toBe(true);

    pending.resolve(
      catalog(
        [{ id: panel === 'Defaults' ? 'typed-model' : previous.model, effortLevels: ['low'] }],
        scope
      )
    );
    await settle();
    expect(tree.container.querySelector('[role="alert"]')?.textContent).toContain(
      'does not support high'
    );
    expect(writes).toEqual([]);
    expect(select(tree.container, label).selectedOptions[0]?.textContent).toBe(
      'high (not offered)'
    );
    await changeSelect(tree.container, label, 'low');
    await act(async () => save.click());
    expect(writes).toEqual([
      panel === 'Defaults'
        ? {
            assistants: { codex: { model: 'typed-model', modelReasoningEffort: 'low' } },
            expectedCodex: { model: previous.model, modelReasoningEffort: null },
          }
        : panel === 'Tiers'
          ? { tiers: { small: { ...previous, effort: 'low' } } }
          : { aliases: { '@personal': { ...previous, effort: 'low' } } },
    ]);
    expect(requests.filter(url => url === catalogUrl)).toHaveLength(1);
  }
);

test('a pending personal save cannot validate effort against a previous credential', async () => {
  seedSettings();
  set(K.providers, [{ id: 'codex', displayName: 'Codex', effortLevels: ['low', 'high'] }]);
  set(K.userAiPrefs, { aliases: { '@personal': previous } });
  const oldCatalog = Promise.withResolvers<Response>();
  let reads = 0;
  const writes: string[] = [];
  mockFetch((url, init) => {
    if (url.includes('/model-catalog')) {
      return ++reads === 1
        ? oldCatalog.promise
        : catalog([{ id: previous.model, effortLevels: ['low'] }], 'user');
    }
    if (init?.method === 'PATCH') writes.push(url);
    return Response.json({ agents: [] });
  });
  const tree = await mount(<AliasesPanel />);
  unmount = tree.unmount;
  await act(async () => button(tree.container, 'Just me').click());
  await changeSelect(tree.container, 'Effort', 'high');
  const save = button(tree.container, 'Save changes');
  await act(async () => save.click());
  await act(async () => {
    await deleteProviderKey('openai');
  });
  oldCatalog.resolve(catalog([{ id: previous.model, effortLevels: ['high'] }], 'user'));
  await settle();
  expect(writes).toEqual([]);
  expect(tree.container.querySelector('[role="alert"]')?.textContent).toContain('Could not verify');
  await act(async () => save.click());
  expect(reads).toBe(2);
  expect(writes).toEqual([]);
  expect(tree.container.querySelector('[role="alert"]')?.textContent).toContain(
    'does not support high'
  );
});

test('a closed picker uses model metadata another field already loaded', async () => {
  const requests = mockFetch(() => catalog([{ id: 'custom/model', effortLevels: ['low'] }]));
  const tree = await mount(
    <>
      <Picker label="First" />
      <Picker label="Second" />
    </>
  );
  unmount = tree.unmount;
  expect(requests).toEqual([]);
  await open(input(tree.container, 'First'));
  const efforts = tree.container.querySelectorAll<HTMLSelectElement>('select[aria-label="Effort"]');
  expect(efforts).toHaveLength(2);
  for (const effort of efforts) {
    expect([...effort.options].map(option => [option.value, option.disabled])).toEqual([
      ['', false],
      ['high', true],
      ['low', false],
    ]);
  }
  expect(input(tree.container, 'Second').getAttribute('aria-expanded')).toBe('false');
  expect(requests).toHaveLength(1);
});

test('switching a tier or alias provider clears the draft and waits to open the catalog', async () => {
  const requests = mockFetch(() => catalog([{ id: 'new-model' }]));
  seedSettings();
  const tree = await mount(
    <>
      <ModelTiersPanel />
      <AliasesPanel />
    </>
  );
  unmount = tree.unmount;
  expect(requests).toEqual([]);
  expect(input(tree.container, 'small model').value).toBe('previous-model');
  expect(input(tree.container).value).toBe('previous-model');

  await changeSelect(tree.container, 'small provider', 'claude');
  await changeSelect(tree.container, 'Provider', 'claude');

  expect(input(tree.container, 'small model').value).toBe('');
  expect(input(tree.container).value).toBe('');
  expect(requests).toEqual([]);
  await open(input(tree.container, 'small model'));
  await open(input(tree.container));
  expect(requests).toEqual(['/api/providers/claude/model-catalog?scope=install']);
});

test('a tier provider switch requires a new model before saving and Default still unsets', async () => {
  seedSettings();
  const writes: unknown[] = [];
  let small: typeof previous | null = previous;
  mockFetch((url, init) => {
    if (url.includes('model-catalog')) return catalog([{ id: 'new-model' }]);
    if (init?.method === 'PATCH' && typeof init.body === 'string') {
      const update = JSON.parse(init.body) as { tiers: { small: typeof previous | null } };
      writes.push(update);
      small = update.tiers.small;
    }
    return Response.json({ config: { tiers: small === null ? {} : { small } } });
  });
  const tree = await mount(<ModelTiersPanel />);
  unmount = tree.unmount;
  const save = button(tree.container, 'Save changes');

  await changeSelect(tree.container, 'small provider', 'claude');
  await act(async () => save.click());
  expect(writes).toEqual([]);
  expect(tree.container.textContent).toContain('Enter a model ID for the small tier');

  const field = input(tree.container, 'small model');
  await open(field);
  await press(field, 'ArrowDown');
  await press(field, 'Enter');
  await act(async () => save.click());
  await settle();
  expect(writes).toEqual([{ tiers: { small: { provider: 'claude', model: 'new-model' } } }]);

  await changeSelect(tree.container, 'small provider', '');
  expect(input(tree.container, 'small model').value).toBe('');
  await act(async () => save.click());
  expect(writes[1]).toEqual({ tiers: { small: null } });
});

test('an incomplete alias rename sends no deletion and a completed rename saves both changes', async () => {
  seedSettings();
  const writes: unknown[] = [];
  const aliases: Record<string, TierEntry> = { '@test': previous };
  mockFetch((url, init) => {
    if (url.includes('model-catalog')) return catalog([{ id: 'new-model' }]);
    if (init?.method === 'PATCH' && typeof init.body === 'string') {
      const update = JSON.parse(init.body) as { aliases: Record<string, TierEntry | null> };
      writes.push(update);
      applyBindingPatch(aliases, update.aliases);
    }
    return Response.json({ config: { aliases } });
  });
  const tree = await mount(<AliasesPanel />);
  unmount = tree.unmount;
  const save = button(tree.container, 'Save changes');
  await changeSelect(tree.container, 'Provider', 'claude');
  await act(async () => save.click());
  expect(writes).toEqual([]);
  expect(tree.container.textContent).toContain(
    'Enter a name, provider, and model ID for alias row 1'
  );

  await enterText(input(tree.container, 'Alias name'), '@renamed');
  await act(async () => save.click());
  expect(writes).toEqual([]);
  expect(tree.container.textContent).toContain(
    'Enter a name, provider, and model ID for alias row 1'
  );

  const field = input(tree.container);
  await open(field);
  await press(field, 'ArrowDown');
  await press(field, 'Enter');
  await act(async () => save.click());
  expect(writes).toEqual([
    { aliases: { '@test': null, '@renamed': { provider: 'claude', model: 'new-model' } } },
  ]);
});

test.each(['Tiers', 'Aliases'] as const)(
  '%s offers personal editing only after its own baseline arrives',
  async panel => {
    seedSettings();
    invalidate(K.userAiPrefs, { discardData: true });
    const prefs = Promise.withResolvers<void>();
    const personal = { provider: 'codex', model: 'personal-model' };
    const retained = { ...personal, model: ' padded-model ', effort: 'high' } as const;
    const saved: Record<'tiers' | 'aliases', Record<string, TierEntry>> = {
      tiers: { small: personal, medium: retained, large: personal },
      aliases: { '@mine': personal, '@retained': retained },
    };
    const writes: unknown[] = [];
    const requests = mockFetch((url, init) => {
      if (url === '/api/auth/me/ai-prefs') return prefs.promise.then(() => Response.json(saved));
      if (init?.method === 'PATCH' && typeof init.body === 'string') {
        const key = panel === 'Tiers' ? 'tiers' : 'aliases';
        const body = JSON.parse(init.body) as Record<string, Record<string, TierEntry | null>>;
        writes.push({ url, body });
        applyBindingPatch(saved[key], body[key]);
        return Response.json(saved);
      }
      throw new Error(`Unexpected request: ${url}`);
    });
    const tree = await mount(panel === 'Tiers' ? <ModelTiersPanel /> : <AliasesPanel />);
    unmount = tree.unmount;
    const field = () => input(tree.container, panel === 'Tiers' ? 'small model' : 'Alias name');
    expect(
      [...tree.container.querySelectorAll('button')].some(b => b.textContent === 'Just me')
    ).toBe(false);
    if (panel === 'Tiers') await changeSelect(tree.container, 'small provider', 'claude');
    else await enterText(field(), '@install-edit');

    prefs.resolve();
    await settle();
    expect(field().value).toBe(panel === 'Tiers' ? '' : '@install-edit');
    await act(async () => button(tree.container, 'Just me').click());
    expect(field().value).toBe(panel === 'Tiers' ? 'personal-model' : '@mine');
    expect(button(tree.container, 'Save changes').disabled).toBe(true);

    if (panel === 'Tiers') await changeSelect(tree.container, 'small provider', '');
    else await enterText(field(), '@renamed');
    await act(async () => button(tree.container, 'Save changes').click());
    expect(writes).toEqual([
      panel === 'Tiers'
        ? {
            url: '/api/auth/me/ai-prefs/tiers',
            body: { tiers: { small: null } },
          }
        : {
            url: '/api/auth/me/ai-prefs/aliases',
            body: { aliases: { '@renamed': personal, '@mine': null } },
          },
    ]);
    expect(requests.filter(url => url.includes('model-catalog'))).toEqual([]);
    expect(panel === 'Tiers' ? saved.tiers.medium : saved.aliases['@retained']).toEqual(retained);
  }
);

test.each([
  ['Defaults', 'Codex default model', AssistantConfigPanel],
  ['Tiers', 'small model', ModelTiersPanel],
  ['Aliases', 'Model', AliasesPanel],
] as const)(
  '%s resets a normalized no-op edit without sending a request',
  async (_name, label, Panel) => {
    seedSettings();
    set(K.config, {
      config: {
        assistant: 'codex',
        assistants: { codex: { model: previous.model } },
        tiers: { small: previous },
        aliases: { '@test': previous },
      },
    });
    set(K.providerModelCatalog('codex', 'install'), runtimeCatalog([{ id: previous.model }]));
    const requests = mockFetch(url => {
      throw new Error(`Unexpected request: ${url}`);
    });
    const tree = await mount(<Panel />);
    unmount = tree.unmount;
    const field = input(tree.container, label);
    const save = button(tree.container, 'Save changes');
    expect(save.disabled).toBe(true);
    await enterText(field, `  ${previous.model}  `);
    expect(save.disabled).toBe(false);
    await act(async () => save.click());
    expect(field.value).toBe(previous.model);
    expect(save.disabled).toBe(true);
    expect(requests).toEqual([]);
  }
);

test.each(['Defaults', 'Tiers', 'Aliases'] as const)(
  '%s locks its fields from Save through catalog validation, PATCH and the resulting reload',
  async panel => {
    seedSettings();
    set(K.providers, [{ id: 'codex', displayName: 'Codex', effortLevels: ['high'] }]);
    const config = {
      config: {
        assistant: 'codex',
        assistants: { codex: { model: previous.model } },
        aliases: { '@test': previous },
        tiers: { small: previous },
      },
    };
    set(K.config, config);
    const catalogRead = Promise.withResolvers<Response>();
    const write = Promise.withResolvers<Response>();
    const readBack = Promise.withResolvers<Response>();
    const requests = mockFetch((url, init) => {
      if (url.includes('model-catalog')) return catalogRead.promise;
      if (init?.method === 'PATCH') return write.promise;
      if (url === '/api/config') return readBack.promise;
      throw new Error(`Unexpected request: ${url}`);
    });
    const tree = await mount(
      panel === 'Defaults' ? (
        <AssistantConfigPanel />
      ) : panel === 'Tiers' ? (
        <ModelTiersPanel />
      ) : (
        <AliasesPanel />
      )
    );
    unmount = tree.unmount;
    const label =
      panel === 'Defaults' ? 'Codex effort' : panel === 'Tiers' ? 'small effort' : 'Effort';
    const entry = input(
      tree.container,
      panel === 'Defaults'
        ? 'Codex default model'
        : panel === 'Tiers'
          ? 'small model'
          : 'Alias name'
    );
    await changeSelect(tree.container, label, 'high');
    await act(async () => button(tree.container, 'Save changes').click());
    expect(requests).toHaveLength(1);
    expect(entry.closest('fieldset:disabled')).not.toBeNull();
    catalogRead.resolve(catalog([{ id: previous.model, effortLevels: ['high'] }]));
    await settle();
    expect(requests).toHaveLength(2);
    expect(entry.closest('fieldset:disabled')).not.toBeNull();
    write.resolve(Response.json(config));
    await settle();
    expect(requests.at(-1)).toBe('/api/config');
    expect(entry.closest('fieldset:disabled')).not.toBeNull();
    readBack.resolve(Response.json(config));
    await settle();
    expect(entry.closest('fieldset:disabled')).toBeNull();
    expect(button(tree.container, 'Save changes').disabled).toBe(true);
  }
);

function tierAndAliasConfig(tierModel: string, aliasName: string) {
  return {
    config: {
      tiers: { small: { ...previous, model: tierModel } },
      aliases: { [aliasName]: previous },
    },
  };
}

test('saving an alias preserves an unsaved tier edit after the shared config reload', async () => {
  seedSettings();
  const saved = tierAndAliasConfig(previous.model, '@renamed');
  const requests = mockFetch((url, init) => {
    if (url.includes('model-catalog')) return catalog([]);
    if (init?.method === 'PATCH' || url === '/api/config') return Response.json(saved);
    throw new Error(`Unexpected request: ${url}`);
  });
  const tree = await mount(
    <>
      <AliasesPanel />
      <ModelTiersPanel />
    </>
  );
  unmount = tree.unmount;
  const [aliases, tiers] = tree.container.querySelectorAll<HTMLElement>('section');
  await enterText(input(tiers, 'small model'), 'my-tier-edit');
  await enterText(input(aliases, 'Alias name'), '@renamed');
  await act(async () => button(aliases, 'Save changes').click());
  await settle();
  expect(requests).toContain('/api/config');
  expect(input(aliases, 'Alias name').value).toBe('@renamed');
  expect(button(aliases, 'Save changes').disabled).toBe(true);
  expect(input(tiers, 'small model').value).toBe('my-tier-edit');
  expect(button(tiers, 'Save changes').disabled).toBe(false);
});

test('two saving panels stay locked until their current shared config response arrives', async () => {
  seedSettings();
  const tierRead = Promise.withResolvers<Response>();
  const aliasRead = Promise.withResolvers<Response>();
  const savedTier = tierAndAliasConfig('saved-tier', '@test');
  const savedBoth = tierAndAliasConfig('saved-tier', '@renamed');
  const reads = [tierRead, aliasRead];
  let configReads = 0;
  mockFetch((url, init) => {
    if (url.includes('model-catalog')) return catalog([]);
    if (init?.method === 'PATCH' && url === '/api/config/tiers') return Response.json(savedTier);
    if (init?.method === 'PATCH' && url === '/api/config/aliases') return Response.json(savedBoth);
    if (url === '/api/config') return reads[configReads++].promise;
    throw new Error(`Unexpected request: ${url}`);
  });
  const tree = await mount(
    <>
      <AliasesPanel />
      <ModelTiersPanel />
    </>
  );
  unmount = tree.unmount;
  const [aliases, tiers] = tree.container.querySelectorAll<HTMLElement>('section');
  await enterText(input(tiers, 'small model'), 'saved-tier');
  await enterText(input(aliases, 'Alias name'), '@renamed');
  await act(async () => button(tiers, 'Save changes').click());
  await act(async () => button(aliases, 'Save changes').click());
  expect(configReads).toBe(2);
  tierRead.resolve(Response.json(savedTier));
  await settle();
  expect(input(tiers, 'small model').closest('fieldset:disabled')).not.toBeNull();
  expect(input(aliases, 'Alias name').closest('fieldset:disabled')).not.toBeNull();

  aliasRead.resolve(Response.json(savedBoth));
  await settle();
  expect(input(tiers, 'small model').closest('fieldset:disabled')).toBeNull();
  expect(input(aliases, 'Alias name').closest('fieldset:disabled')).toBeNull();
  expect(input(tiers, 'small model').value).toBe('saved-tier');
  expect(input(aliases, 'Alias name').value).toBe('@renamed');
  expect(button(tiers, 'Save changes').disabled).toBe(true);
  expect(button(aliases, 'Save changes').disabled).toBe(true);
});
