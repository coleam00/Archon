/**
 * The trigger operation: `archon trigger retry-hand-off`, which finishes a hand-off that trigger
 * files which did not read left incomplete, by the stopped item's ref. It names no start: what the
 * files start then is a start of its own (`./start-operations`). It is the implementation of its
 * declaration in `./operator-declarations`; every surface reaches it through the operator table.
 *
 * Core records what the files start (`retryHandOff`); starting it is the surface's
 * (`handOffRetryDeps`).
 */
import { stoppedRunIdOfRef } from '@archon/workflows/attention-item-refs';
import { z } from 'zod';
import type { HandOffFile } from '../workflows/retry-handoff';
import { attentionStartSchema } from './attention-operations';
import type { HandOffRetryDeps } from './hand-off-retry';
import { inputInvalidRefusalSchema, operationOver, refusalSet } from './operation';
import { operatorDeclarations } from './operator-declarations';
import { notPermittedRefusalSchema, notPermittedRefusals } from './run-authorization';
import { startsOf } from './start-read-back';

/** A listed file a hand-off retry could not hand on: it still does not read, or its asks are open. */
const notHandedOnFileSchema = z.discriminatedUnion('status', [
  z.object({
    file: z.string(),
    status: z.literal('still_unread'),
    reason: z.string(),
    fix: z.string(),
  }),
  z.object({ file: z.string(), status: z.literal('waits_for_asks') }),
]);

const triggerRetryHandOffRefusals = refusalSet({
  name: 'TriggerRetryHandOffRefusal',
  schema: z.discriminatedUnion('code', [
    z.object({ code: z.literal('unknown_ref'), message: z.string() }),
    z.object({ code: z.literal('not_incomplete'), message: z.string() }),
    z.object({
      code: z.literal('not_handed_on'),
      message: z.string(),
      files: z.array(notHandedOnFileSchema),
    }),
    z.object({ code: z.literal('end_unreadable'), message: z.string() }),
    /** Only the operator side or an admin may hand an end on: it starts work nobody asked for by name. */
    notPermittedRefusalSchema,
    inputInvalidRefusalSchema,
  ]),
  byCode: {
    unknown_ref: {
      kind: 'unknown',
      meaning: 'The ref is not the ref of a stopped item, or no run has the id in it.',
    },
    not_incomplete: {
      kind: 'conflict',
      meaning:
        "The run's stop lists no trigger file that could not be read, so there is no hand-off to finish.",
    },
    not_handed_on: {
      kind: 'conflict',
      meaning:
        "No listed trigger file could be handed on, and nothing was written. files says why for each: it still cannot be read, or it waits for the run's open asks.",
    },
    end_unreadable: {
      kind: 'conflict',
      meaning:
        "The run's end cannot be read again from its recorded workflow, so nothing was handed on. The message gives the cause.",
    },
    ...notPermittedRefusals,
  },
});

const { refuse } = triggerRetryHandOffRefusals;

/**
 * What a hand-off retry did with each file the stop listed: `handed_on` with the starts it
 * made, each as its receipt reads once the surface started it, a refused binding with its
 * reason; `replay` when it was already handed on (by another retry, or by the settlement of
 * the run's asks); or why it was not handed on.
 */
const handOffRetryResultSchema = z.object({
  ref: z.string(),
  runId: z.string(),
  files: z.array(
    z.discriminatedUnion('status', [
      z.object({
        file: z.string(),
        status: z.literal('handed_on'),
        starts: z.array(attentionStartSchema),
      }),
      z.object({ file: z.string(), status: z.literal('replay') }),
      ...notHandedOnFileSchema.options,
    ])
  ),
});

export type HandOffRetryResult = z.infer<typeof handOffRetryResultSchema>;

const operation = operationOver<HandOffRetryDeps>();

/** Hand a stopped run's end on to the trigger files that did not read when it completed. */
const triggerRetryHandOff = operation(operatorDeclarations.triggerRetryHandOff, {
  input: z.strictObject({
    ref: z
      .string()
      .min(1)
      .describe(
        'The stopped item whose hand-off is incomplete, by the ref the attention queue lists'
      ),
  }),
  result: handOffRetryResultSchema,
  refusals: {
    set: triggerRetryHandOffRefusals,
    codes: ['unknown_ref', 'not_incomplete', 'not_handed_on', 'end_unreadable'],
  },
  run: (deps, input) => retryHandOffOf(deps, input.ref),
});

/** The hand-off retry of the stopped item `ref` names, each start read back once started. */
async function retryHandOffOf(deps: HandOffRetryDeps, ref: string) {
  const runId = stoppedRunIdOfRef(ref);
  const result =
    runId === undefined
      ? ({
          kind: 'unknown_ref',
          message: `'${ref}' is not the ref of a stopped item: a hand-off is retried by the ref attention lists the item under, \`stopped:\` and its run's id.`,
        } as const)
      : await deps.handOffRetry.retryHandOff(runId);
  switch (result.kind) {
    case 'unknown_ref':
    case 'not_incomplete':
    case 'end_unreadable':
      return refuse({ code: result.kind, message: result.message });
    case 'not_handed_on':
      return refuse({
        code: result.kind,
        message: result.message,
        files: result.files.flatMap(file =>
          file.status === 'still_unread' || file.status === 'waits_for_asks' ? [file] : []
        ),
      });
    case 'retried': {
      const files: HandOffRetryResult['files'] = [];
      for (const file of result.files) files.push(await handOffFileOf(deps, file));
      return { ok: true as const, result: { ref, runId: result.runId, files } };
    }
  }
}

async function handOffFileOf(
  deps: HandOffRetryDeps,
  file: HandOffFile
): Promise<HandOffRetryResult['files'][number]> {
  if (file.status !== 'handed_on') return file;
  const starts = await startsOf(deps.handOffRetry.getStartReceipt, file.written);
  return { file: file.file, status: 'handed_on', starts };
}

/** The trigger operations; each is an entry on the operator table. */
export const triggerOperationEntries = { triggerRetryHandOff } as const;
