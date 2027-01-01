/**
 * Reading one run (`archon workflow get`): the implementation of its declaration in
 * `./operator-declarations`; the operator table holds it. It answers with the run's document
 * (`@archon/workflows/run-document`), or with the start that waits under the id, from the one read
 * of a run (`../workflows/run-read`).
 */
import { runDocument, runDocumentSchema } from '@archon/workflows/run-document';
import { z } from 'zod';
import type { RunReader } from '../workflows/run-read';
import { waitingStartDocument, waitingStartSchema } from '../workflows/waiting-start-read';
import { inputInvalidRefusalSchema, operationOver, refusalSet } from './operation';
import { operatorDeclarations } from './operator-declarations';
import { unknownRunRefusal, unknownRunRefusals, unknownRunRefusalSchema } from './run-target';

const runGetRefusals = refusalSet({
  name: 'RunGetRefusal',
  schema: z.discriminatedUnion('code', [unknownRunRefusalSchema, inputInvalidRefusalSchema]),
  byCode: unknownRunRefusals,
});

/** Anyone may read a run. */
const runGet = operationOver<{ runReads: RunReader }>()(operatorDeclarations.runGet, {
  input: z.strictObject({
    run: z
      .string()
      .min(1)
      .describe('The full id of the run, or of a start that has no run yet; never a prefix'),
    verbose: z
      .boolean()
      .optional()
      .describe("Add each node's output, timing, execution and provider sessions"),
    throughput: z
      .boolean()
      .optional()
      .describe('Add the effective output tokens per second of each agent attempt'),
  }),
  result: z.discriminatedUnion('kind', [runDocumentSchema, waitingStartSchema]),
  refusals: { set: runGetRefusals, codes: ['unknown_run'] },
  run: async ({ runReads }, { run: id, verbose = false, throughput }) => {
    const named = await runReads.read(id, { throughput });
    switch (named.kind) {
      case 'run':
        return { ok: true, result: runDocument(named.read, { verbose }) };
      case 'start':
        return { ok: true, result: waitingStartDocument(named.start, named.project) };
      case 'missing':
        return runGetRefusals.refuse(unknownRunRefusal(id, named));
    }
  },
});

/** The read of one run; an entry on the operator table. */
export const runGetOperationEntries = { runGet } as const;
