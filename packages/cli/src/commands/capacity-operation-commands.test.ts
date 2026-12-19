// @archon-test-isolated
/**
 * `archon capacity set --resource <name> --limit <n>` as it ships: the CLI's dispatch builds
 * the operation's production deps, so the set writes the install config and drains the hosts
 * the install's trigger files name, handing each start that now fits to its executor (here the
 * in-process one, which queues it instead of spawning `trigger execute`).
 */
import '../test-support/in-process-executor';
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { removeTempTree } from '@archon/paths/test-utils';
import type { ResourceStartIntent } from '@archon/workflows/schemas/resource-start';
import { captureCli } from '../test-support/command';
import { queuedStarts } from '../test-support/in-process-executor';

const HOST = 'capacity-host';
let home: string;

beforeAll(async () => {
  home = await mkdtemp(join(tmpdir(), 'archon-capacity-commands-'));
  process.env.ARCHON_HOME = home;
  process.env.DATABASE_URL = '';
  await mkdir(join(home, 'triggers'), { recursive: true });
  await writeFile(
    join(home, 'triggers', 'checks.json'),
    JSON.stringify({
      version: 1,
      sourceInstanceId: 'checks',
      binding: {
        bindingId: 'checks',
        bindingRevision: null,
        hostId: HOST,
        runAsUserId: 'operator',
        resource: 'checks',
        overlap: 'queue',
        launch: { cwd: home, workflowName: 'check', inputs: {}, isolation: { kind: 'in-place' } },
      },
    })
  );
});

afterAll(async () => {
  const { closeDatabase } = await import('@archon/core/db/connection');
  await closeDatabase();
  await removeTempTree(home);
});

test('a raise on a full resource starts its queued start before the command returns, and the holder keeps running', async () => {
  // Loaded only now, so the database they open is the scratch home's.
  const { createWorkflowStore } = await import('@archon/core/workflows/store-adapter');
  const { createCodebase } = await import('@archon/core/db/codebases');
  const store = createWorkflowStore();
  const codebaseId = (await createCodebase({ name: 'capacity', default_cwd: home })).id;
  const intent = (): ResourceStartIntent => {
    const id = crypto.randomUUID();
    return {
      resource: 'checks',
      capacity: 1,
      hostId: HOST,
      overlap: 'queue',
      launch: {
        version: 2,
        run: {
          id,
          workflow_name: 'check',
          codebase_id: codebaseId,
          user_message: '',
          metadata: {},
        },
        execution: {
          cwd: join(home, id),
          conversationId: 'capacity',
          isolation: { kind: 'in-place' },
        },
      },
    };
  };
  const holder = intent();
  const waiting = intent();
  expect(await store.admitResourceStart(holder)).toMatchObject({ status: 'admitted' });
  await store.claimPendingWorkflowRun(holder.launch.run.id);
  expect(await store.admitResourceStart(waiting)).toMatchObject({ status: 'queued' });

  const { status, stdout } = await captureCli(
    ['capacity', 'set', '--resource', 'checks', '--limit', '2', '--json', '--cwd', home],
    // The install's host is the one its trigger file names, adopting no host name.
    { ARCHON_HOME: home, ARCHON_TRIGGER_HOST: HOST }
  );
  expect(JSON.parse(stdout)).toMatchObject({
    ok: true,
    resource: 'checks',
    limit: 2,
    previous: null,
    drainedHosts: [HOST],
    failures: [],
    slot: { limit: 2, source: 'install_config', queued: [] },
    undrainedHosts: [],
  });
  expect(status).toBe(0);
  expect(queuedStarts()).toEqual([{ requestId: waiting.launch.run.id, hostId: HOST }]);
  expect((await store.getWorkflowRun(holder.launch.run.id))?.status).toBe('running');
  expect(await readFile(join(home, 'config.yaml'), 'utf8')).toContain('checks: 2');
});
