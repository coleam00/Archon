/**
 * The trigger fires a dry run's executed code asked for. None is sent, so none is a start
 * receipt: a receipt needs the whole binding, and a rule's name alone does not give one. They
 * are kept in a file of the simulation's own beside its scratch store, which the CLI process the
 * code calls appends to and the dry run reads before the scratch goes.
 */
import { appendFile, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { isMissingPathError } from '@archon/paths/missing-path';
import { z } from 'zod';
import { jsonValueSchema } from '../output-ref';
import { startOverridesSchema } from '../schemas/start-overrides';

export const dryRunFireSchema = z.object({
  /** The path of the node that fired. */
  node: z.string(),
  target: z.discriminatedUnion('kind', [
    z.object({
      kind: z.literal('rule'),
      pack: z.string(),
      rule: z.string(),
      /** The project the fire named; null means the calling run's. */
      project: z.string().nullable(),
    }),
    /** A binding file, by the path the fire gave. */
    z.object({ kind: z.literal('file'), file: z.string() }),
  ]),
  inputs: z.record(z.string(), jsonValueSchema),
  /** `unsettled` when what decides the item, a rule's mapping or the run's item, was not read. */
  item: z.discriminatedUnion('kind', [
    z.object({ kind: z.literal('key'), key: z.string() }),
    z.object({ kind: z.literal('none') }),
    z.object({ kind: z.literal('unsettled') }),
  ]),
  deliveryId: z.string().nullable(),
  priority: z.boolean(),
  startOverrides: startOverridesSchema.pick({ config: true, models: true }).optional(),
  /** What a real fire checks and the dry run could not. */
  unchecked: z.array(z.string()),
});
export type DryRunFire = z.infer<typeof dryRunFireSchema>;

function uncheckedOf({
  target,
  item,
  deliveryId,
  priority,
}: Omit<DryRunFire, 'unchecked'>): string[] {
  return [
    target.kind === 'rule'
      ? 'whether the rule is registered in that project, and what its file says'
      : "whether the file's run-as user exists",
    'whether the project directory and the workflow exist, and whether the workflow takes these inputs',
    ...(item.kind === 'unsettled'
      ? [
          `which item the start is on${priority ? ', and whether there is one to give priority' : ''}`,
        ]
      : []),
    ...(deliveryId === null ? [] : ['whether the delivery id was used before']),
    'whether the start could be prepared, and would be admitted (holds, limits, overlap)',
  ];
}

function firesPath(storeRoot: string): string {
  return join(storeRoot, 'dry-run-fires.jsonl');
}

/** Lists a fire for the dry run whose scratch store is at `storeRoot`. */
export async function recordDryRunFire(
  storeRoot: string,
  fire: Omit<DryRunFire, 'unchecked'>
): Promise<void> {
  const listed = dryRunFireSchema.parse({ ...fire, unchecked: uncheckedOf(fire) });
  await appendFile(firesPath(storeRoot), `${JSON.stringify(listed)}\n`);
}

/** The fires listed so far, in order. */
export async function readDryRunFires(storeRoot: string): Promise<DryRunFire[]> {
  let text: string;
  try {
    text = await readFile(firesPath(storeRoot), 'utf8');
  } catch (error) {
    // The first fire creates the file.
    if (isMissingPathError(error)) return [];
    throw error;
  }
  return text
    .split('\n')
    .filter(line => line !== '')
    .map(line => dryRunFireSchema.parse(JSON.parse(line)));
}

function formatItem(item: DryRunFire['item']): string {
  switch (item.kind) {
    case 'key':
      return `item ${JSON.stringify(item.key)}`;
    case 'none':
      return 'no item';
    case 'unsettled':
      return 'item not given';
  }
}

/** A fire as `workflow dry-run` prints it. Given values are JSON, so each stays on its line. */
export function formatDryRunFire(fire: DryRunFire): string[] {
  const { target, deliveryId, startOverrides } = fire;
  const parts = [
    target.kind === 'file'
      ? `file ${JSON.stringify(target.file)}`
      : `rule ${JSON.stringify(`${target.pack}/${target.rule}`)}`,
    ...(target.kind === 'rule' && target.project !== null
      ? [`project ${JSON.stringify(target.project)}`]
      : []),
    `inputs ${JSON.stringify(fire.inputs)}`,
    formatItem(fire.item),
    deliveryId === null ? 'no delivery id' : `delivery id ${JSON.stringify(deliveryId)}`,
    ...(fire.priority ? ['priority'] : []),
    ...(startOverrides?.config ? [`config ${JSON.stringify(startOverrides.config.path)}`] : []),
    ...(startOverrides?.models ? [`models ${JSON.stringify(startOverrides.models)}`] : []),
  ];
  return [
    `Fire (not sent) from ${fire.node}: ${parts.join(', ')}`,
    `  not checked: ${fire.unchecked.join('; ')}`,
  ];
}
