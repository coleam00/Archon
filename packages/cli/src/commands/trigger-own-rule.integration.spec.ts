// @archon-test-isolated
// @archon-test-scheduled
// Scheduled-only: a real CLI process and a detached executor per pack take it over the 10 s
// budget of a normal run. trigger-fire-rule.integration.spec.ts proves the lookup in process.
/**
 * A script of a pack starts another rule of its own pack by name, after a plain `pack bindings
 * --apply`: for a pack of the project, one in the Archon home and an installed one, whose key
 * carries its owner. The script's `archon` is a real CLI process, as in any run, so this is the
 * one proof that the engine, the script module and the CLI agree on whose rule is meant.
 */
import { expect, test } from 'bun:test';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { trackTempRoots } from '@archon/paths/test-utils';
import { packTreePath, receiptPath } from '@archon/plugin-manifest/store';
import { route } from '../test-support/cli-route';
import { NO_BUNDLED_DEFAULTS } from '../test-support/trigger-store-fixture';
import { awaitCompletedRuns, HOST, makeFixture, runOf } from '../test-support/run-ended-fixture';

const track = trackTempRoots();

/** A pack whose workflow `<name>-start` fires the pack's rule `follow-up`, with no file name. */
function packFiles(name: string): Record<string, string> {
  return {
    [`${name}-start/${name}-start.yaml`]: `name: ${name}-start
description: Start the pack's follow-up.
mutates_checkout: false
nodes:
  - id: go
    runtime: bun
    script: |
      import { trigger } from 'archon:script';
      trigger.fire({ rule: 'follow-up' }, {}, { deliveryId: 'once', priority: true });
`,
    [`${name}-next/${name}-next.yaml`]: `name: ${name}-next
description: The follow-up.
mutates_checkout: false
nodes:
  - id: done
    bash: echo done
`,
    '.pack/pack.yaml': `bindings:
  follow-up:
    workflow: ${name}-next
    resource: next
    overlap: queue
    isolation: { kind: in-place }
`,
  };
}

function write(directory: string, files: Record<string, string>): void {
  for (const [name, body] of Object.entries(files)) {
    mkdirSync(dirname(join(directory, name)), { recursive: true });
    writeFileSync(join(directory, name), body);
  }
}

/** Install the pack as `acme/<name>`, the way `archon plugin add` leaves it. */
function install(home: string, name: string): void {
  const plugins = join(home, 'plugins');
  const id = `acme/${name}`;
  const commit = 'a'.repeat(40);
  const manifest = {
    schemaVersion: 1,
    kind: 'workflow-pack',
    name,
    description: name,
    entrypoints: Object.fromEntries(
      [`${name}-start`, `${name}-next`].map(entry => [entry, `${entry}/${entry}.yaml`])
    ),
  };
  write(packTreePath(plugins, id, commit), {
    ...packFiles(name),
    'archon-plugin.json': JSON.stringify(manifest),
  });
  const receipt = receiptPath(plugins, id);
  mkdirSync(dirname(receipt), { recursive: true });
  const installedAt = new Date(0).toISOString();
  writeFileSync(receipt, JSON.stringify({ schemaVersion: 1, id, manifest, commit, installedAt }));
}

test('a pack of the project, of the home and an installed one each fire their own rule by name', async () => {
  const fixture = await makeFixture(track, 'own-rule');
  write(fixture.projectRoot, { '.archon/config.yaml': NO_BUNDLED_DEFAULTS });
  write(join(fixture.projectRoot, '.archon', 'workflows', 'local-kit'), packFiles('local-kit'));
  write(join(fixture.archonHome, 'workflows', 'home-kit'), packFiles('home-kit'));
  install(fixture.archonHome, 'shared-kit');
  const { runAsUserId } = JSON.parse(await fixture.cli(route.trigger, ['trigger', 'whoami'])) as {
    runAsUserId: string;
  };
  const packs = [
    { key: 'local-kit', start: 'local-kit-start', next: 'local-kit-next' },
    { key: 'home-kit', start: 'home-kit-start', next: 'home-kit-next' },
    {
      key: 'acme.shared-kit',
      start: 'acme/shared-kit:shared-kit-start',
      next: 'acme/shared-kit:shared-kit-next',
    },
  ];
  for (const { key, start } of packs) {
    await fixture.cli(route.pack, [
      ...['pack', 'bindings', key, '--repo', 'github.com/acme/widgets', '--apply'],
      ...['--host', HOST, '--run-as', runAsUserId, '--cwd', fixture.projectRoot],
    ]);
    await fixture.cli(route.run, [...runOf(start), '--item', key]);
  }
  await fixture.settle();
  const runs = await awaitCompletedRuns(fixture, packs.length * 2);
  // Each follow-up is its own pack's, started by that pack's run on the item both are on, and
  // the item has the priority its fire asked for.
  const startedBy = fixture.rows<{ workflow: string; item: string; actor: string }>(
    `SELECT w.workflow_name AS workflow, i.key AS item, r.source_actor AS actor
     FROM remote_agent_start_receipts r
     JOIN remote_agent_start_receipt_bindings b ON b.receipt_id = r.id
     JOIN remote_agent_resource_start_requests q ON q.receipt_id = b.receipt_id
     JOIN remote_agent_workflow_runs w ON w.id = q.id
     JOIN remote_agent_items i ON i.id = w.item_id
     JOIN remote_agent_item_priorities p ON p.item_id = i.id
     WHERE r.delivery_id = 'once'`
  );
  expect(startedBy).toHaveLength(packs.length);
  for (const { key, start, next } of packs) {
    const source = runs.find(run => run.workflow_name === start);
    expect(startedBy.find(({ workflow }) => workflow === next)).toMatchObject({
      item: key,
      actor: expect.stringContaining(source?.id ?? 'no run'),
    });
  }
});
