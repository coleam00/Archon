import { afterEach, expect, test } from 'bun:test';
import { act, useState } from 'react';
import { installDom } from '../factory/test-dom.test-helpers';
import type { CatalogModel } from '../lib/model-options';
import type { SettingsScope } from '../skills';
import { invalidate, set } from '../store/cache';
import { K } from '../store/keys';

const { dom, mount, settle } = await installDom();
const { ModelEffortSelect, ModelPickerField } = await import('./ModelPickerField');
const { ModelTiersPanel } = await import('./ModelTiersPanel');
const { AliasesPanel } = await import('./AliasesPanel');
const { prefetchProviderModels } = await import('../skills/providers');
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
  return Response.json({ status: 'ready', source: 'runtime', credentialScope, models });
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

async function changeProvider(root: HTMLElement, name: string, value: string): Promise<void> {
  const provider = root.querySelector<HTMLSelectElement>(`select[aria-label="${name}"]`);
  if (provider === null) throw new Error(`Missing provider field ${name}`);
  await act(async () => {
    provider.value = value;
    provider.dispatchEvent(new dom.Event('change', { bubbles: true }) as unknown as Event);
  });
}

async function open(field: HTMLInputElement): Promise<void> {
  await act(async () => field.focus());
  await settle();
}

async function press(field: HTMLInputElement, key: string): Promise<void> {
  await act(async () => {
    field.dispatchEvent(
      new dom.KeyboardEvent('keydown', { key, bubbles: true }) as unknown as Event
    );
  });
}

test('loads on demand, reuses a prefetched result, and selects a model by keyboard', async () => {
  const requests = mockFetch(() =>
    catalog([{ id: 'new-model', label: 'New model', effortLevels: ['low'] }])
  );
  const tree = await mount(<Picker />);
  unmount = tree.unmount;
  const field = input(tree.container);
  expect(requests).toEqual([]);

  prefetchProviderModels('codex', 'install');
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
});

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
  await open(input(tree.container, 'Personal'));
  expect(tree.container.textContent).toContain('personal-model');
  expect(tree.container.textContent).not.toContain('shared-model');
  expect(requests).toEqual([
    '/api/providers/codex/model-catalog?scope=install',
    '/api/providers/codex/model-catalog?scope=user',
  ]);
});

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

function seedSettings(): void {
  set(K.config, { config: { tiers: { small: previous }, aliases: { '@test': previous } } });
  set(K.providers, [
    { id: 'codex', displayName: 'Codex' },
    { id: 'claude', displayName: 'Claude' },
  ]);
  set(K.userAiPrefs, {});
  set(K.providerConnections, { agents: [] });
}

test('switching a tier or alias provider prefetches the new list and clears the old model draft', async () => {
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

  await changeProvider(tree.container, 'small provider', 'claude');
  await changeProvider(tree.container, 'Provider', 'claude');

  expect(input(tree.container, 'small model').value).toBe('');
  expect(input(tree.container).value).toBe('');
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

  await changeProvider(tree.container, 'small provider', 'claude');
  await act(async () => save.click());
  expect(writes).toEqual([]);
  expect(tree.container.textContent).toContain('Enter a model ID for the small tier');

  const field = input(tree.container, 'small model');
  await open(field);
  await press(field, 'ArrowDown');
  await press(field, 'Enter');
  await act(async () => save.click());
  await settle();
  expect(writes).toEqual([
    { tiers: { small: { provider: 'claude', model: 'new-model' }, medium: null, large: null } },
  ]);

  await changeProvider(tree.container, 'small provider', '');
  await act(async () => save.click());
  expect(writes[1]).toEqual({ tiers: { small: null, medium: null, large: null } });
});

test('an incomplete alias rename sends no deletion and a completed rename saves both changes', async () => {
  seedSettings();
  const writes: unknown[] = [];
  mockFetch((url, init) => {
    if (url.includes('model-catalog')) return catalog([{ id: 'new-model' }]);
    if (init?.method === 'PATCH' && typeof init.body === 'string') {
      writes.push(JSON.parse(init.body) as unknown);
    }
    return Response.json({
      config: { aliases: { '@renamed': { provider: 'claude', model: 'new-model' } } },
    });
  });
  const tree = await mount(<AliasesPanel />);
  unmount = tree.unmount;
  const save = button(tree.container, 'Save changes');
  await changeProvider(tree.container, 'Provider', 'claude');
  await act(async () => save.click());
  expect(writes).toEqual([]);
  expect(tree.container.textContent).toContain(
    'Enter a name, provider, and model ID for alias row 1'
  );

  const name = input(tree.container, 'Alias name');
  const setValue = Object.getOwnPropertyDescriptor(dom.HTMLInputElement.prototype, 'value')?.set;
  if (setValue === undefined) throw new Error('Missing input value setter');
  await act(async () => {
    setValue.call(name, '@renamed');
    name.dispatchEvent(new dom.Event('input', { bubbles: true }) as unknown as Event);
  });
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
