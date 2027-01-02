import { afterAll, afterEach, beforeEach, expect, test } from 'bun:test';
import { act, type ReactElement } from 'react';
import { installDom } from '../factory/test-dom.test-helpers';
import { invalidate } from '../store/cache';
import { K } from '../store/keys';
import { AliasesPanel } from './AliasesPanel';
import { AssistantConfigPanel } from './AssistantConfigPanel';
import { EnvVarsDialog } from './EnvVarsDialog';
import { ModelTiersPanel } from './ModelTiersPanel';

const { dom, mount, settle } = await installDom();

/** What the server answers about the caller; the console decides from nothing else. */
let mayAdmin: boolean;
let patches: string[];
let posts: { path: string; body: unknown }[];
let unmount: (() => Promise<void>) | undefined;

const opus = { provider: 'claude', model: 'opus-x' };
const prefs = { defaultProvider: 'claude', tiers: { large: opus }, aliases: { '@mine': opus } };
const reads: Record<string, () => unknown> = {
  '/api/config': () => ({
    config: {
      assistant: 'claude',
      assistants: {},
      tiers: { large: opus },
      aliases: { '@fast': opus },
    },
    database: 'sqlite',
  }),
  '/api/providers': () => ({ providers: [{ id: 'claude', displayName: 'Claude' }] }),
  '/api/auth/me/ai-prefs': () => prefs,
  '/api/auth/providers': () => ({ available: [], subscriptionAvailable: [], agents: [] }),
  '/api/project-env/list?project=p': () => ({
    project: { id: 'p', name: 'P' },
    names: ['API_URL'],
  }),
  '/api/operator/whoami': () => ({ by: null, byProof: null, role: null, mayAdmin }),
};

globalThis.fetch = Object.assign(
  async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const path = String(input);
    if (init?.method === 'PATCH') {
      patches.push(path);
      return Response.json(prefs);
    }
    if (init?.method === 'POST') {
      posts.push({ path, body: JSON.parse(String(init.body)) });
      return Response.json({ project: { id: 'p', name: 'P' }, name: 'ANSWERED' });
    }
    if (/^\/api\/providers\/claude\/models\?/.test(path)) {
      return Response.json({ state: 'unsupported' });
    }
    const read = reads[path];
    if (!read) throw new Error(`the test fetched ${path}`);
    return Response.json(read());
  },
  { preconnect: globalThis.fetch.preconnect }
);

function clearCache(): void {
  for (const key of [K.config, K.providers, K.userAiPrefs, K.providerConnections, K.whoami]) {
    invalidate(key);
  }
}

beforeEach(() => {
  clearCache();
  patches = [];
  posts = [];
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

const buttons = (container: HTMLElement): string[] =>
  [...container.querySelectorAll('button')].map(b => b.getAttribute('aria-label') ?? b.innerText);

function input(container: HTMLElement, label: string): HTMLInputElement {
  const found = container.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`);
  if (!found) throw new Error(`No ${label} field`);
  return found;
}

async function click(container: HTMLElement, text: string): Promise<void> {
  const button = [...container.querySelectorAll('button')].find(b => b.textContent === text);
  if (!button) throw new Error(`No button '${text}'`);
  await act(async () => button.click());
  await settle();
}

async function type(field: HTMLInputElement, value: string): Promise<void> {
  // React tracks the value through the prototype setter; set it there so onChange fires.
  const setter = Object.getOwnPropertyDescriptor(dom.HTMLInputElement.prototype, 'value')?.set;
  await act(async () => {
    setter?.call(field, value);
    field.dispatchEvent(new dom.Event('input', { bubbles: true }) as unknown as Event);
  });
  await settle();
}

const dialog = <EnvVarsDialog projectId="p" projectName="P" open onClose={() => undefined} />;

test.each([
  ['Model Tiers', <ModelTiersPanel />, ['Save changes'], 'large model'],
  [
    'Aliases',
    <AliasesPanel />,
    ['Save changes', '+ Add alias', 'Remove alias @fast'],
    'Alias name',
  ],
  ['Defaults', <AssistantConfigPanel />, ['Save changes'], 'Claude default model'],
  ['project variables', dialog, ['Remove API_URL', '+Add variable'], undefined],
] as const)(
  '%s: a member reads the settings without the controls the operator has',
  async (_name, panel, controls, field) => {
    mayAdmin = true;
    const operator = await open(panel);
    for (const control of controls) expect(buttons(operator)).toContain(control);
    if (field) expect(input(operator, field).closest('fieldset:disabled')).toBeNull();
    expect(operator.textContent).not.toContain('Only the operator or an admin may');
    await unmount?.();

    clearCache();
    mayAdmin = false;
    const member = await open(panel);
    for (const control of controls) expect(buttons(member)).not.toContain(control);
    if (field) expect(input(member, field).closest('fieldset:disabled')).not.toBeNull();
    else expect(member.textContent).toContain('API_URL');
    expect(member.textContent).toContain('Only the operator or an admin may');
  }
);

test('the operator sets a project variable, and removes one once they confirm', async () => {
  mayAdmin = true;
  const container = await open(dialog);
  await click(container, '+Add variable');
  const field = (placeholder: string): HTMLInputElement => {
    const found = container.querySelector<HTMLInputElement>(`input[placeholder="${placeholder}"]`);
    if (!found) throw new Error(`No ${placeholder} field`);
    return found;
  };
  await type(field('NAME'), 'NEW_TOKEN');
  await type(field('value'), 'synthetic');
  await click(container, 'Save');
  expect(posts).toEqual([
    {
      path: '/api/project-env/set',
      body: { project: 'p', name: 'NEW_TOKEN', value: 'synthetic' },
    },
  ]);

  posts = [];
  let confirmed = false;
  // The test window has no confirm of its own.
  window.confirm = () => confirmed;
  const remove = container.querySelector<HTMLButtonElement>('[aria-label="Remove API_URL"]');
  if (!remove) throw new Error('No remove button');
  await act(async () => remove.click());
  await settle();
  expect(posts).toEqual([]);

  confirmed = true;
  await act(async () => remove.click());
  await settle();
  expect(posts).toEqual([
    { path: '/api/project-env/unset', body: { project: 'p', name: 'API_URL' } },
  ]);
});

test('a member still saves their own settings', async () => {
  mayAdmin = false;
  for (const [panel, label, save, path] of [
    [<ModelTiersPanel key="t" />, 'large model', 'Save changes', '/api/auth/me/ai-prefs/tiers'],
    [<AliasesPanel key="a" />, 'Model', 'Save changes', '/api/auth/me/ai-prefs/aliases'],
  ] as const) {
    const container = await open(panel);
    await click(container, 'Just me');
    expect(container.textContent).not.toContain('Only the operator or an admin may');
    expect(input(container, label).closest('fieldset:disabled')).toBeNull();
    await type(input(container, label), 'mine');
    await click(container, save);
    expect(patches.pop()).toBe(path);
    await unmount?.();
  }

  const defaults = await open(<AssistantConfigPanel />);
  const own = input(defaults, 'Your default chat model');
  expect(own.closest('fieldset:disabled')).toBeNull();
  await type(own, 'mine');
  await click(defaults, 'Save');
  expect(patches).toEqual(['/api/auth/me/ai-prefs/default']);
});
