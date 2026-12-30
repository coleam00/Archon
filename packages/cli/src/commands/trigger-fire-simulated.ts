/**
 * `archon trigger fire` from code a dry run executes: everything a fire checks without an
 * install, then a line for the dry run to list. It opens no store and starts nothing. What only
 * an install could check is listed as unchecked (`recordDryRunFire`).
 */
import { randomUUID } from 'node:crypto';
import { fireItemWithoutInstall } from '@archon/core/workflows/fire-binding';
import { recordDryRunFire } from '@archon/workflows/dry-run/fires';
import { packOf } from '../triggers/registered-rule';
import { readCallingNode, readCallingPack } from '../utils/calling-node';
import { writeJsonLine } from '../utils/stdout';
import {
  fireStartOverrides,
  loadFireConfig,
  readFire,
  type FireFlagOptions,
} from './trigger-fire-flags';

export async function simulateFire(
  storeRoot: string,
  options: FireFlagOptions,
  env: NodeJS.ProcessEnv
): Promise<void> {
  const { target, layer, eventInputs } = await readFire(options);
  const runId = env.WORKFLOW_ID ?? '';
  const { nodePath } = readCallingNode(runId, env);
  const listed =
    target.kind === 'file'
      ? { kind: target.kind, file: target.file }
      : {
          kind: target.kind,
          pack: packOf(target.name, { pack: readCallingPack(runId, env) }),
          rule: target.name.rule,
          project: target.project ?? null,
        };
  const source =
    target.kind === 'file'
      ? { file: target.file, config: await loadFireConfig(target.file) }
      : null;
  const startOverrides = await fireStartOverrides(options, layer, false);
  const { item, noItem, priority, deliveryId = null } = options;
  await recordDryRunFire(storeRoot, {
    node: nodePath,
    target: listed,
    inputs: eventInputs ?? {},
    item: await fireItemWithoutInstall({ source, item, noItem, priority, eventInputs }),
    deliveryId,
    priority: priority === true,
    startOverrides,
  });
  process.stderr.write('Dry run: fire listed, nothing started.\n');
  // The receipt's shape as far as a caller reads it, with no binding, as none was prepared.
  await writeJsonLine({
    id: `dry-run-${randomUUID()}`,
    simulated: true,
    deliveryId,
    bindings: [],
    holds: [],
  });
}
