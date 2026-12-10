import { afterAll, afterEach, beforeEach, expect, test } from 'bun:test';
import { act, type ReactElement } from 'react';
import { installDom } from '../factory/test-dom.test-helpers';
import { invalidate } from '../store/cache';
import { K } from '../store/keys';
import type { AgentCredentials } from '../skills';
import { AgentCredentialCard } from './AgentCredentialCard';
import { AliasesPanel } from './AliasesPanel';
import { ModelTiersPanel } from './ModelTiersPanel';

const { mount, settle } = await installDom();

const opus = { provider: 'claude', model: 'opus' };
const codexNotChecked: AgentCredentials = {
  id: 'codex',
  displayName: 'Codex',
  catalog: 'static',
  readiness: 'not_checked',
  credentials: [],
};

let unmount: (() => Promise<void>) | undefined;
let checks: string[];
/** When set, the credential check request fails with this status. */
let checkFailure: number | undefined;

const reads: Record<string, () => unknown> = {
  '/api/config': () => ({
    config: { assistant: 'claude', assistants: {}, tiers: {}, aliases: { '@keep': opus } },
    database: 'sqlite',
  }),
  '/api/providers': () => ({
    providers: [
      { id: 'claude', displayName: 'Claude', effortLevels: ['low', 'high'] },
      { id: 'codex', displayName: 'Codex', effortLevels: ['low', 'high'] },
    ],
  }),
  '/api/auth/me/ai-prefs': () => ({}),
  '/api/auth/providers': () => ({
    enabled: false,
    connections: [],
    available: [],
    subscriptionAvailable: [],
    agents: [codexNotChecked],
  }),
  '/api/providers/pi/models?scope=install': () => ({ state: 'not_connected' }),
};

globalThis.fetch = Object.assign(
  async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const path = String(input);
    if (init?.method === 'POST' && path === '/api/providers/codex/credential-check') {
      checks.push(path);
      if (checkFailure !== undefined) {
        return Response.json({ error: 'check request failed' }, { status: checkFailure });
      }
      return Response.json({ state: 'usable', source: 'native' });
    }
    const read = reads[path];
    if (!read) throw new Error(`the test fetched ${path}`);
    return Response.json(read());
  },
  { preconnect: globalThis.fetch.preconnect }
);

function clearCache(): void {
  for (const key of [
    K.config,
    K.providers,
    K.userAiPrefs,
    K.providerConnections,
    K.providerModels('pi', 'install'),
  ]) {
    invalidate(key);
  }
}

beforeEach(() => {
  checks = [];
  checkFailure = undefined;
  clearCache();
});
afterEach(async () => {
  await unmount?.();
  unmount = undefined;
});
afterAll(clearCache);

async function open(tree: ReactElement): Promise<HTMLElement> {
  const mounted = await mount(tree);
  unmount = mounted.unmount;
  await settle();
  return mounted.container;
}

test("Check on a not-checked agent runs that agent's own check and shows the answer", async () => {
  const container = await open(
    <AgentCredentialCard
      agent={codexNotChecked}
      connections={[]}
      connectEnabled={false}
      piModelCounts={new Map()}
    />
  );
  expect(container.textContent).toContain('not checked');
  const button = [...container.querySelectorAll('button')].find(b => b.textContent === 'Check');
  if (!button) throw new Error('No Check button');
  await act(async () => button.click());
  await settle();

  expect(checks).toEqual(['/api/providers/codex/credential-check']);
  expect(container.textContent).toContain('usable');
});

test('a Check that fails does not leave the previous answer on screen', async () => {
  const container = await open(
    <AgentCredentialCard
      agent={codexNotChecked}
      connections={[]}
      connectEnabled={false}
      piModelCounts={new Map()}
    />
  );
  const press = async (): Promise<void> => {
    const button = [...container.querySelectorAll('button')].find(b => b.textContent === 'Check');
    if (!button) throw new Error('No Check button');
    await act(async () => button.click());
    await settle();
  };
  await press();
  expect(container.textContent).toContain('usable');

  checkFailure = 500;
  await press();
  expect(checks).toHaveLength(2);
  expect(container.textContent).not.toContain('usable');
});

test.each([
  ['tiers', <ModelTiersPanel />],
  ['aliases', <AliasesPanel />],
])('the %s provider picker marks a not-checked agent', async (_name, panel) => {
  const container = await open(panel);
  const codexOptions = [...container.querySelectorAll('option')].filter(
    option => option.getAttribute('value') === 'codex'
  );
  expect(codexOptions.length).toBeGreaterThan(0);
  for (const option of codexOptions) expect(option.textContent).toContain('not checked');
});
