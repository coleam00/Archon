/**
 * The item config operation's conformance fixtures: every surface (core called directly, the
 * CLI, HTTP) runs them through its own transport, from `runOperatorConformance`, and must
 * return the same result, or the same refusal, for the same input.
 */
import { describe, expect, test } from 'bun:test';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { projectKeyForCodebase } from '@archon/paths/archon-paths';
import type { ConformanceHost } from './operation.conformance';
import { invokeOperation } from './operation';
import { operatorOperations } from './operator-operations';

export function itemConfigConformance(host: ConformanceHost): void {
  describe('item config operation', () => {
    const { call } = host;
    const configFile = async (name: string, body: string): Promise<string> => {
      const path = join(host.home, name);
      await writeFile(path, body);
      return path;
    };
    const claude = () => configFile('claude.yaml', 'env:\n  PROVIDER: claude\n');
    const refused = (code: string) => ({
      ok: false as const,
      refusal: expect.objectContaining({ code, message: expect.stringMatching(/\S/) }),
    });
    /** A run on `item` in the conformance project, started on the sealed config `label` names. */
    async function runOn(item: string, label: string) {
      const { sealWorkflowRunConfig } = await import('../config/run-config');
      return host.store.createWorkflowRun({
        workflow_name: 'build',
        user_message: '',
        codebase_id: host.codebaseId,
        item_key: item,
        metadata: {
          run_config: sealWorkflowRunConfig(
            { envVars: { PROVIDER: 'codex' } },
            { kind: 'cli', label }
          ),
        },
      });
    }

    test("an item's next start runs on the config set; its running run and queued start keep theirs", async () => {
      const running = await runOn('cfg-item', 'codex.yaml');
      const itemId = running.item_id ?? '';
      const item = await host.store.getItem(itemId);
      // A start queued on the item before the set, with its launch sealed.
      const requestId = crypto.randomUUID();
      const launch = JSON.stringify({
        version: 2,
        run: {
          id: requestId,
          workflow_name: 'build',
          codebase_id: host.codebaseId,
          user_message: '',
          metadata: {},
        },
        execution: {
          cwd: host.home,
          conversationId: 'conformance',
          isolation: { kind: 'in-place' },
        },
      });
      const { getDatabase } = await import('../db/connection');
      await getDatabase().query(
        "INSERT INTO remote_agent_resource_slots (resource_key) VALUES ('cfg') ON CONFLICT DO NOTHING"
      );
      await getDatabase().query(
        `INSERT INTO remote_agent_resource_start_requests
           (id, resource_key, host_id, overlap_policy, status, launch, item_id)
         VALUES ($1, 'cfg', 'cfg-host', 'queue', 'queued', $2, $3)`,
        [requestId, launch, itemId]
      );

      const outcome = await call('itemConfigSet', {
        project: 'conformance',
        item: 'cfg-item',
        config: await claude(),
      });
      expect(outcome).toEqual({
        ok: true,
        result: {
          items: [
            {
              item: { projectKey: item?.projectKey, key: 'cfg-item' },
              runConfig: {
                source: { kind: 'cli', label: 'claude.yaml' },
                keys: ['env.PROVIDER'],
                at: expect.any(String),
                via: expect.any(String),
                by: null,
                fromRun: null,
              },
              keeps: {
                runs: [expect.objectContaining({ id: running.id, status: 'pending' })],
                queued: [{ requestId, workflow: 'build' }],
                preparing: [],
              },
            },
          ],
          unread: [],
        },
      });

      // The run in progress keeps the config it started with, and the queued start its launch.
      expect((await host.store.getWorkflowRun(running.id))?.metadata.run_config).toEqual(
        running.metadata.run_config
      );
      const stored = await getDatabase().query<{ launch: unknown }>(
        'SELECT launch FROM remote_agent_resource_start_requests WHERE id = $1',
        [requestId]
      );
      const launchOf = (value: unknown) =>
        typeof value === 'string' ? (JSON.parse(value) as unknown) : value;
      expect(launchOf(stored.rows[0]?.launch)).toEqual(JSON.parse(launch));

      // A start after the set runs on the new config.
      const { itemStartConfig } = await import('../workflows/start-configuration');
      const next = await itemStartConfig(
        host.store,
        async () => ({ projectKey: item?.projectKey ?? '', key: 'cfg-item', item }),
        {},
        async () => {
          throw new Error("A start on the item's own config records nothing.");
        }
      );
      expect(next).toEqual({
        runConfig: {
          layer: { envVars: { PROVIDER: 'claude' } },
          source: { kind: 'cli', label: 'item cfg-item (claude.yaml)' },
        },
        record: undefined,
      });
    });

    test('a project target sets every open item, passes a closed one and names one whose state does not read', async () => {
      const { createCodebase } = await import('../db/codebases');
      const codebase = await createCodebase({
        name: 'cfg-project',
        default_cwd: join(host.home, 'cfg-project'),
      });
      const projectKey = projectKeyForCodebase(codebase, codebase.default_cwd);
      for (const key of ['open', 'merged', 'ended', 'unread'])
        await host.store.recordItemLanding({ projectKey, key, branch: 'main', fromRun: null });
      await host.store.recordItemMerge({
        projectKey,
        key: 'merged',
        change: 'https://example.test/pull/1',
        commit: null,
        at: new Date().toISOString(),
        via: 'cli',
        fromRun: null,
      });
      const ended = await host.store.getItemRuns(projectKey, 'ended');
      await host.store.recordItemEnd({
        itemId: ended?.item.id ?? '',
        key: 'ended',
        reason: 'done',
        via: 'cli',
        by: null,
        fromRun: null,
      });
      // A merge row that does not read: whether the item is closed is unknown.
      const unread = await host.store.getItemRuns(projectKey, 'unread');
      const { getDatabase } = await import('../db/connection');
      await getDatabase().query(
        `INSERT INTO remote_agent_item_merges (item_id, change, merged_at, via) VALUES ($1, '', $2, 'cli')`,
        [unread?.item.id, new Date().toISOString()]
      );

      const outcome = await call('itemConfigSet', {
        project: 'cfg-project',
        config: await claude(),
      });
      expect(outcome).toMatchObject({
        ok: true,
        result: {
          items: [{ item: { projectKey, key: 'open' } }],
          unread: [{ key: 'unread' }],
        },
      });
      for (const key of ['merged', 'ended', 'unread']) {
        const found = await host.store.getItemRuns(projectKey, key);
        expect(await host.store.getItemRunConfig(found?.item.id ?? '')).toBeNull();
      }
    });

    test('an unknown item is refused and not written; a config that does not read changes nothing', async () => {
      expect(
        await call('itemConfigSet', {
          project: 'conformance',
          item: 'cfg-no-such-item',
          config: await claude(),
        })
      ).toEqual(refused('unknown_item'));
      const projectKey = (
        await host.store.getItem((await runOn('cfg-kept', 'codex.yaml')).item_id ?? '')
      )?.projectKey;
      expect(await host.store.getItemRuns(projectKey ?? '', 'cfg-no-such-item')).toBeNull();
      expect(
        await call('itemConfigSet', {
          project: 'conformance',
          item: 'cfg-kept',
          config: await configFile('bad.yaml', 'commands:\n  folder: x\n'),
        })
      ).toEqual(refused('config_invalid'));
      expect(
        await call('itemConfigSet', {
          project: 'conformance',
          item: 'cfg-kept',
          config: 'claude.yaml',
        })
      ).toEqual(refused('input_invalid'));
      expect(
        await call('itemConfigSet', { project: 'no such project', config: await claude() })
      ).toEqual(refused('unknown_project'));
      const kept = await host.store.getItemRuns(projectKey ?? '', 'cfg-kept');
      expect(await host.store.getItemRunConfig(kept?.item.id ?? '')).toBeNull();
    });

    test('only the operator or an admin may set it', async () => {
      const { getDatabase } = await import('../db/connection');
      await getDatabase().query(
        "INSERT INTO remote_agent_users (id, role) VALUES ('cfg-member', 'member'), ('cfg-admin', 'admin')"
      );
      await runOn('cfg-auth', 'codex.yaml');
      const config = await claude();
      const setAs = (userId: string) =>
        invokeOperation(
          operatorOperations.itemConfigSet,
          host.deps,
          { project: 'conformance', item: 'cfg-auth', config },
          { kind: 'user', userId },
          'conformance'
        );
      expect(await setAs('cfg-member')).toEqual(refused('not_permitted'));
      expect(await setAs('cfg-admin')).toMatchObject({ ok: true });
    });
  });
}
