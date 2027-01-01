import { expect, test } from 'bun:test';
import { OpenAPIHono } from '@hono/zod-openapi';
import type { InstalledPlugins } from '@archon/core/plugins/installed';
import type { MarketplacePlugin } from '@archon/core/plugins/catalog';
import { keptMarketplace, registerPluginRoutes, type PluginRouteDeps } from './api.plugins';

const installed: InstalledPlugins = {
  plugins: [
    {
      id: 'acme/tools',
      kind: 'forge',
      name: 'forge-x',
      tag: 'v1',
      commit: 'a'.repeat(40),
      archon: null,
      executable: 'archon-forge-x',
    },
    {
      id: 'acme/kit',
      kind: 'workflow-pack',
      name: 'kit',
      tag: null,
      commit: null,
      folder: { path: '/packs/kit', digest: 'b'.repeat(40) },
      archon: null,
      update: { state: 'available', folder: '/packs/kit' },
    },
  ],
  broken: [{ id: 'acme/old', state: 'unreadable', message: 'Repair it', repairs: ['remove'] }],
  configured: [
    { kind: 'chat', source: 'chat.plugins.0', plugin: 'mine', command: '/secret/path' },
    { kind: 'forge', problem: 'bad block' },
  ],
};

function app(deps: Partial<PluginRouteDeps>): OpenAPIHono {
  const hono = new OpenAPIHono();
  registerPluginRoutes(hono, {
    installed: async () => installed,
    marketplace: async () => ({ generatedAt: '2026-12-29T00:00:00Z', plugins: [] }),
    change: async () => ({ report: [], needsRestart: false }),
    ...deps,
  });
  return hono;
}

test('the installed plugins are served without the commands that run them', async () => {
  const response = await app({}).request('/api/plugins');
  expect(response.status).toBe(200);
  const body = await response.text();
  expect(JSON.parse(body)).toMatchObject({
    plugins: [{ id: 'acme/tools', tag: 'v1' }, installed.plugins[1]],
    broken: installed.broken,
    configured: [{ plugin: 'mine' }, { problem: 'bad block' }],
  });
  expect(body).not.toContain('/secret/path');
  expect(body).not.toContain('archon-forge-x');
});

test('GitHub is asked for updates only when the caller asks', async () => {
  const asked: boolean[] = [];
  const hono = app({
    installed: async ({ updates }) => {
      asked.push(updates);
      return installed;
    },
  });
  for (const query of ['', '?updates=true', '?updates=false'])
    expect((await hono.request(`/api/plugins${query}`)).status).toBe(200);
  expect(asked).toEqual([false, true, false]);
  expect((await hono.request('/api/plugins?updates=maybe')).status).toBe(400);
});

test('a catalog that cannot be read is an error with its reason, not an empty marketplace', async () => {
  const response = await app({
    marketplace: async () => {
      throw new Error('Could not read the plugin catalog: HTTP 500');
    },
  }).request('/api/plugins/marketplace');
  expect(response.status).toBe(503);
  expect(await response.json()).toMatchObject({
    error: 'Could not read the plugin catalog: HTTP 500',
  });
});

const listed = (id: string, kind: string): MarketplacePlugin => ({
  id,
  kind,
  name: id,
  description: '',
  official: false,
  archived: false,
  archon: null,
  pushedAt: '2026-12-01T00:00:00Z',
  compatible: true,
  installCommand: `archon plugin add ${id}`,
});

test('a search is answered by every word, with the notice for unvetted plugins', async () => {
  const response = await app({
    marketplace: async () => ({
      generatedAt: '',
      plugins: [listed('acme/one', 'forge'), listed('acme/two', 'chat')],
    }),
  }).request('/api/plugins/marketplace?search=FORGE+acme');
  const body = (await response.json()) as { notice: string; plugins: { id: string }[] };
  expect(body.plugins.map(({ id }) => id)).toEqual(['acme/one']);
  expect(body.notice).toContain('not reviewed');
});

test('the catalog is kept for a minute, and a failed read is not kept', async () => {
  let at = 0;
  let reads = 0;
  const read = keptMarketplace(
    async () => {
      reads++;
      if (reads === 1) throw new Error('down');
      return { generatedAt: String(reads), plugins: [] };
    },
    () => at
  );
  await expect(read()).rejects.toThrow('down');
  expect((await read()).generatedAt).toBe('2');
  expect((await read()).generatedAt).toBe('2');
  at = 60_000;
  expect((await read()).generatedAt).toBe('3');
});

test('a change is passed on, and a refused one answers with the reason', async () => {
  const hono = app({
    change: async (change, plugin) => {
      if (plugin === 'acme/no') throw new Error('acme/no is not installed');
      return { report: [`${change} ${plugin}`], needsRestart: true };
    },
  });
  const send = (body: unknown): Response | Promise<Response> =>
    hono.request('/api/plugins', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
  const done = await send({ change: 'add', plugin: 'acme/tools@v1' });
  expect(done.status).toBe(200);
  expect(await done.json()).toEqual({ report: ['add acme/tools@v1'], needsRestart: true });
  const refused = await send({ change: 'remove', plugin: 'acme/no' });
  expect(refused.status).toBe(422);
  expect(await refused.json()).toMatchObject({ error: 'acme/no is not installed' });
  expect((await send({ change: 'copy', plugin: 'acme/tools' })).status).toBe(400);
});
