import { z } from 'zod';
import { itemReadSchema } from '../item-read';
import { itemWindowSchema } from '../item-window';
import { runResultSchema } from '../run-result-document';
import { itemChangeSchema } from '../schemas/item-change';
import { itemLandingSchema } from '../schemas/item-landing';
import { itemLinkSchema } from '../schemas/item-link';
import { itemMergeRecordedSchema } from '../schemas/item-merge';
import { nodeOutcomesListingSchema } from '../schemas/node-outcomes';
import { resourceStartDispositionSchema } from '../schemas/resource-start';
import { runRepositorySourceSchema } from '../schemas/run-repository';
import {
  stateClaimResultSchema,
  stateConflictSchema,
  stateDocumentSummarySchema,
  stateLeaseViewSchema,
  statePatchOpSchema,
  stateRevisionSchema,
} from '../state-document-store';

/** One contract type of `archon:script`: its name there, what it is, and its JSON Schema. */
export interface ScriptContractType {
  readonly name: string;
  readonly doc: string;
  readonly schema: unknown;
}

const types: readonly (readonly [string, string, z.ZodType, 'input' | 'output'])[] = [
  [
    'StateLease',
    "A document's lease; `live` says whether its run still owns it.",
    stateLeaseViewSchema,
    'output',
  ],
  ['StateRevision', 'One revision of a state document.', stateRevisionSchema, 'output'],
  [
    'StateDocumentSummary',
    'A state document as a listing without values reports it.',
    stateDocumentSummarySchema,
    'output',
  ],
  [
    'StatePatchOp',
    'One operation of a state patch; `path` is a JSON Pointer.',
    statePatchOpSchema,
    'input',
  ],
  [
    'StateConflict',
    'Why the store refused a state write without making it.',
    stateConflictSchema,
    'output',
  ],
  [
    'StateClaimResult',
    'What `state claim` took, and why it passed over each earlier candidate.',
    stateClaimResultSchema,
    'output',
  ],
  [
    'NodeOutcomesListing',
    "The engine's listing of what each node of the run has recorded.",
    nodeOutcomesListingSchema,
    'output',
  ],
  [
    'ItemRead',
    'The item a run belongs to: its runs, open questions, answers with rulings, oldest first, and links.',
    itemReadSchema,
    'output',
  ],
  [
    'ItemWindow',
    "A page of the project's items with a run started in a window, each as `ItemRead` but for the item's spend, and with each run's stored total as its `spend`: for a run that has not ended, null or left from when it last stopped (paused, failed or cancelled).",
    itemWindowSchema,
    'output',
  ],
  [
    'RunResult',
    'A run of this project as `runResult()` reads it: its status, outcome, and returned value or why it has none.',
    runResultSchema,
    'output',
  ],
  [
    'ItemLink',
    'A link between two items, as the engine records it; `ended` is null while it is active.',
    itemLinkSchema,
    'output',
  ],
  [
    'ItemMergeRecorded',
    '`recorded` is false when the item already carried a merge; `merge` is then the first.',
    itemMergeRecordedSchema,
    'output',
  ],
  ['ItemLanding', "The branch an item's change lands on.", itemLandingSchema, 'output'],
  [
    'ItemChange',
    'The change proposed for an item, such as its pull request URL.',
    itemChangeSchema,
    'output',
  ],
  [
    'StartDisposition',
    'The admission a fired trigger binding got.',
    resourceStartDispositionSchema,
    'output',
  ],
  [
    'RunRepositorySource',
    "Where the run's repository comes from, as the engine delivers it in `ARCHON_RUN_REPOSITORY`.",
    runRepositorySourceSchema,
    'output',
  ],
];

/**
 * The engine-owned shapes a script reads and writes through `archon:script`, as JSON
 * Schema for the generator of its declaration file. The zod schemas stay the owner. A
 * value zod cannot state (any JSON) is left open.
 *
 * Each contract type is stated whole. The schemas' metadata is left out (an empty registry):
 * an `id` there names an OpenAPI component, which JSON Schema would extract into `$defs`,
 * and the declaration file has one type per contract name, no components to refer to.
 */
export function scriptContractTypes(): ScriptContractType[] {
  return types.map(([name, doc, schema, io]) => ({
    name,
    doc,
    schema: z.toJSONSchema(schema, { io, unrepresentable: 'any', metadata: z.registry() }),
  }));
}
