import { expect, test } from 'bun:test';
import { OpenAPIHono } from '@hono/zod-openapi';
import type { InstalledPlugins } from '@archon/core/plugins/installed';
import { registerPluginRoutes, type PluginRouteDeps } from './api.plugins';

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
  ],
  broken: [{ id: 'acme/old', state: 'unreadable', message: 'Repair it' }],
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
    ...deps,
  });
  return hono;
}

test('the installed plugins are served without the commands that run them', async () => {
  const response = await app({}).request('/api/plugins');
  expect(response.status).toBe(200);
  const body = await response.text();
  expect(JSON.parse(body)).toMatchObject({
    plugins: [{ id: 'acme/tools', tag: 'v1' }],
    broken: installed.broken,
    configured: [{ plugin: 'mine' }, { problem: 'bad block' }],
  });
  expect(body).not.toContain('/secret/path');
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
