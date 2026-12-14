/** The backup operations through the routes the server registers, over a scratch install. */
import { expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdir, mkdtemp, realpath, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { OpenAPIHono } from '@hono/zod-openapi';
import type { ConversationLockManager } from '@archon/core';
import { removeTempTree } from '@archon/paths/test-utils';
import type { WebAdapter } from '../adapters/web';
import { registerApiRoutes } from './api';

test('the server backs up its install and lists the backup', async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'archon-api-home-backups-')));
  const keys = [
    'ARCHON_HOME',
    'DATABASE_URL',
    'GITHUB_APP_PRIVATE_KEY',
    'GITHUB_APP_PRIVATE_KEY_PATH',
  ];
  const saved = keys.map(key => process.env[key]);
  try {
    const home = join(root, 'home');
    await mkdir(home);
    await writeFile(join(home, 'config.yaml'), 'defaultAssistant: claude\n');
    new Database(join(home, 'archon.db')).close();
    Object.assign(process.env, {
      ARCHON_HOME: home,
      DATABASE_URL: '',
      GITHUB_APP_PRIVATE_KEY: '',
      GITHUB_APP_PRIVATE_KEY_PATH: '',
    });
    const app = new OpenAPIHono();
    registerApiRoutes(app, {} as WebAdapter, {} as ConversationLockManager);
    const to = join(root, 'backups');

    const backedUp = await app.request('/api/home/backups', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ to }),
    });
    const body = (await backedUp.json()) as { path: string };
    expect(backedUp.status).toBe(200);
    expect(body).toMatchObject({ database: { quickCheck: 'ok' } });

    const listed = await app.request(`/api/home/backups?${new URLSearchParams({ from: to })}`);
    expect(listed.status).toBe(200);
    expect(await listed.json()).toMatchObject({ backups: [{ path: body.path }], unreadable: [] });
  } finally {
    keys.forEach((key, index) => {
      const value = saved[index];
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    });
    await removeTempTree(root);
  }
});
