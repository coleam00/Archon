import { cliForgeJsonSchemas } from '@archon/forge';
import { forgeCommandDescriptions, forgeOperationDescriptions } from './forge-operations';
import { forgeRequestHelp } from './forge-request';
import type { CommandHelp, FlagHelp, HelpGroup } from './types';

const requestSchemas = new Map(
  cliForgeJsonSchemas().operations.map(({ op, request }) => [op, request])
);

const dataFlags: FlagHelp[] = [
  {
    spec: '--data <json>',
    description: 'Structured request without operationId or op',
  },
  {
    spec: '--data-file <path|->',
    description:
      'Read that request from a file, or stdin for -, keeping authored content out of argv',
  },
];

/** A forge entry whose request block comes from the operation's schema. */
function forgeEntry(subcommand: string, description: string, op = subcommand): CommandHelp {
  const schema = requestSchemas.get(op);
  if (schema === undefined) throw new Error(`forge operation ${op} declares no request schema`);
  return {
    kind: 'command',
    command: 'forge',
    subcommand,
    spec: `forge ${subcommand} [--json]`,
    description,
    prints:
      'always one JSON document: { operationId, ok: true, result: { op, value } }, or\n{ operationId, ok: false, error, ... }',
    scopedFlags: dataFlags,
    request: forgeRequestHelp(subcommand, schema),
  };
}

export const forgeHelp: HelpGroup = {
  entries: [
    forgeEntry('resolve', forgeOperationDescriptions.resolve),
    forgeEntry('checks', forgeOperationDescriptions['checks.state'], 'checks.state'),
  ],
  scopedOnly: [
    forgeEntry('metadata', forgeCommandDescriptions.metadata),
    forgeEntry('check', forgeCommandDescriptions.check),
    ...Object.entries(forgeOperationDescriptions)
      .filter(([op]) => op !== 'resolve')
      .map(([op, description]) => forgeEntry(op, description)),
  ],
};
