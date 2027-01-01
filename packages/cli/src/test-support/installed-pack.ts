import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { packTreePath, receiptPath } from '@archon/plugin-manifest/store';

/** Install a pack as `acme/stages`, the way `archon plugin add` leaves it; each file an entrypoint. */
export function installPack(archonHome: string, workflowFiles: Record<string, string>): void {
  const pluginsDir = join(archonHome, 'plugins');
  const id = 'acme/stages';
  const commit = 'a'.repeat(40);
  const manifest = {
    schemaVersion: 1,
    kind: 'workflow-pack',
    name: 'stages',
    description: 'stages',
    entrypoints: Object.fromEntries(
      Object.keys(workflowFiles).map(name => [name, `${name}/${name}.yaml`])
    ),
  };
  const tree = packTreePath(pluginsDir, id, commit);
  mkdirSync(tree, { recursive: true });
  writeFileSync(join(tree, 'archon-plugin.json'), JSON.stringify(manifest));
  for (const [name, body] of Object.entries(workflowFiles)) {
    mkdirSync(join(tree, name), { recursive: true });
    writeFileSync(join(tree, name, `${name}.yaml`), body);
  }
  const receipt = receiptPath(pluginsDir, id);
  mkdirSync(join(receipt, '..'), { recursive: true });
  writeFileSync(
    receipt,
    JSON.stringify({
      schemaVersion: 1,
      id,
      manifest,
      commit,
      installedAt: new Date(0).toISOString(),
    })
  );
}
