import { z } from 'zod';

const problemSchema = z.enum(['missing', 'unusable']);

/**
 * Why a rule (an event binding) could not take an event. The source plugin that mapped the event
 * names the part of the rule it did not fit, on its rejection: an input, the item or the wait to
 * wake, each with the `field` it reads (a JSON Pointer, an event field or an input's name, as the
 * rule writes it); the pull request its checkout needs; or `unnamed`, when it named no part.
 * The engine names `run_as`, when it admits a delivery: the rule's run-as user, whom this install
 * does not know.
 *
 * It holds the rule's own words only, never a value from the event: attention prints it, and
 * the events one rule refused for the same fault are one entry there
 * (`listStoredRefusedStarts`). Its own module, so the plugin's contract and the stored refusal
 * both read it.
 */
export const mappingFaultSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('input'),
    input: z.string(),
    field: z.string(),
    problem: problemSchema,
  }),
  z.object({ kind: z.literal('item'), field: z.string(), problem: problemSchema }),
  z.object({ kind: z.literal('wake'), field: z.string(), problem: problemSchema }),
  z.object({ kind: z.literal('checkout') }),
  z.object({ kind: z.literal('unnamed') }),
  z.object({ kind: z.literal('run_as'), userId: z.string() }),
]);
export type MappingFault = z.infer<typeof mappingFaultSchema>;

const PROBLEM_TEXT: Record<z.infer<typeof problemSchema>, string> = {
  missing: 'which the message does not have',
  unusable: 'which holds a value the rule cannot use',
};

/** Why the rule could not take a message, in words. */
export function mappingFaultText(fault: MappingFault): string {
  switch (fault.kind) {
    case 'input':
      return `input '${fault.input}' reads ${fault.field}, ${PROBLEM_TEXT[fault.problem]}`;
    case 'item':
      return `its item reads ${fault.field}, ${PROBLEM_TEXT[fault.problem]}`;
    case 'wake':
      return `the wait it wakes is found by ${fault.field}, ${PROBLEM_TEXT[fault.problem]}`;
    case 'checkout':
      return 'its checkout needs a pull request, and the message names none';
    case 'unnamed':
      return 'the source did not say which field; read it with archon start inspect';
    case 'run_as':
      return `its binding names run-as user '${fault.userId}', whom this install does not know`;
  }
}
