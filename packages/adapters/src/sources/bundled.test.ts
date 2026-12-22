import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, expect, test } from 'bun:test';
import { loadWebhookSourcePlugins } from '@archon/core/workflows/source-plugins';
import { removeTempTree } from '@archon/paths/test-utils';
import { bundledSourcePlugins } from './bundled';

const roots: string[] = [];
afterAll(async () => {
  await Promise.all(roots.splice(0).map(removeTempTree));
});

test('a sources entry naming archon:github observes its label bindings with no module on disk', async () => {
  const root = await mkdtemp(join(tmpdir(), 'archon-bundled-source-'));
  roots.push(root);
  const configPath = join(root, 'sources.json');
  await writeFile(
    configPath,
    JSON.stringify({
      version: 1,
      sources: [
        {
          sourceInstanceId: 'github',
          module: 'archon:github',
          observe: { everySeconds: 60 },
          config: {
            version: 1,
            host: 'github.com',
            bindings: [
              {
                bindingId: 'intake',
                hostId: 'laptop',
                runAsUserId: 'operator',
                resource: 'github:acme/widgets:intake',
                overlap: 'queue',
                launch: {
                  cwd: '/srv/widgets',
                  workflowName: 'take-issue',
                  inputs: {},
                  isolation: { kind: 'default' },
                },
                selector: {
                  kind: 'label.changed',
                  actions: ['added'],
                  repository: { host: 'github.com', path: 'acme/widgets' },
                  predicates: [{ field: 'label.name', equals: 'factory' }],
                },
                inputMapping: {},
              },
            ],
          },
        },
      ],
    }),
    'utf8'
  );

  const host = await loadWebhookSourcePlugins(
    configPath,
    {
      acceptReceipt: async () => ({ receiptId: 'unused', replay: false }),
      isKnownUser: async () => true,
      hasDeliveryReceipt: async () => false,
      getReceipt: async () => null,
      bells: { ring: async () => undefined, recent: async () => [] },
    },
    { observingOnly: true, bundled: bundledSourcePlugins }
  );

  expect(host.observing.map(source => [source.sourceInstanceId, source.labels])).toEqual([
    [
      'github',
      [
        {
          bindingId: 'intake',
          repo: { host: 'github.com', path: 'acme/widgets' },
          label: 'factory',
        },
      ],
    ],
  ]);
});
