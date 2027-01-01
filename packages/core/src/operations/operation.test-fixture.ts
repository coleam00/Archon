/**
 * A throwaway operation table for the surfaces' tests: one entry, `testEcho`, defined here and
 * nowhere else. A surface that serves it with no code of its own for it proves that a new
 * operator operation gets its CLI command and HTTP route from its entry alone.
 */
import { z } from 'zod';
import { inputInvalidRefusalSchema, operationOver, operationTable, refusalSet } from './operation';
import { declareOperations } from './operation-names';
import { notPermittedRefusals, notPermittedRefusalSchema } from './run-authorization';

export const echoRefusals = refusalSet({
  name: 'TestRefusal',
  schema: z.discriminatedUnion('code', [
    z.object({ code: z.literal('echo_refused'), message: z.string() }),
    notPermittedRefusalSchema,
    inputInvalidRefusalSchema,
  ]),
  byCode: {
    echo_refused: { kind: 'conflict', meaning: 'The echo refuses this value.' },
    ...notPermittedRefusals,
  },
});

/**
 * The fixtures' declarations. `testEcho` takes its default command, `test echo`, and `--as`;
 * `testTally` and `testTallyEvery` share `test tally`, as `isolation cleanup` is shared, and
 * refuse `--as`. `testShow` takes its value as the word after its command.
 */
const declared = declareOperations({
  testEcho: {
    resource: 'test',
    action: 'echo',
    permission: 'anyone',
    readOnly: false,
    deletes: null,
    cli: {
      takesAs: true,
      input: {
        value: {
          kind: 'string',
          required: true,
          value: '<value>',
          description: 'The value to echo',
        },
        times: { kind: 'integer', value: '<n>', description: 'How many times to echo it' },
        tag: { kind: 'pairs', value: '<k=v>', description: 'A tag to echo; repeatable' },
        notes: {
          kind: 'pairs',
          flag: 'note',
          value: '<k=text>',
          description: 'A note to echo; repeatable',
          files: {
            flag: 'note-file',
            value: '<k=path>',
            description: "A note from a file's content",
          },
        },
        doc: { kind: 'document', value: '<path>', description: 'A YAML or JSON document to echo' },
      },
    },
    http: { method: 'post', summary: 'Echo a value', failure: 'Failed to echo' },
  },
  testTally: {
    resource: 'test',
    action: 'tally',
    permission: 'anyone',
    readOnly: false,
    deletes: null,
    cli: {
      command: ['test', 'tally'],
      input: {
        atMost: { kind: 'integer', required: true, value: '<n>', description: 'The most to tally' },
      },
      selectedBy: 'atMost',
    },
    http: { method: 'post', summary: 'Tally', failure: 'Failed to tally' },
  },
  testTallyEvery: {
    resource: 'test',
    action: 'tallyEvery',
    permission: 'anyone',
    readOnly: false,
    deletes: null,
    cli: {
      command: ['test', 'tally'],
      modeFlag: { flag: 'tally-all', description: 'Tally every item' },
      input: { includeHidden: { kind: 'boolean', description: 'Count hidden items too' } },
    },
    http: { method: 'post', summary: 'Tally', failure: 'Failed to tally' },
  },
  testShow: {
    resource: 'test',
    action: 'show',
    permission: 'anyone',
    readOnly: true,
    cli: {
      words: ['value'],
      input: {
        whole: { kind: 'boolean', description: 'Show all of it' },
        value: {
          kind: 'string',
          required: true,
          value: '<value>',
          description: 'The value to show',
        },
      },
    },
    http: { method: 'post', summary: 'Show a value', failure: 'Failed to show' },
  },
});

const testEcho = operationOver<object>()(declared.testEcho, {
  input: z.strictObject({
    value: z.string().min(1),
    times: z.number().int().min(1).optional(),
    tag: z.record(z.string(), z.string()).optional(),
    notes: z.record(z.string(), z.string()).optional(),
    doc: z.record(z.string(), z.unknown()).optional(),
  }),
  result: z.object({
    value: z.string(),
    tag: z.record(z.string(), z.string()).optional(),
    notes: z.record(z.string(), z.string()).optional(),
    doc: z.record(z.string(), z.unknown()).optional(),
  }),
  refusals: { set: echoRefusals, codes: ['echo_refused'] },
  run: async (_deps, { value, times = 1, ...echoed }) =>
    value === 'no'
      ? echoRefusals.refuse({ code: 'echo_refused', message: `The echo refuses '${value}'.` })
      : { ok: true, result: { value: value.repeat(times), ...echoed } },
});

export const echoOperations = operationTable({ testEcho });

/**
 * Two operations on one command, as `isolation cleanup` has: `testTally` selected by its
 * number flag `--at-most` (or `--data-file`), `testTallyEvery` by its mode flag `--tally-all`,
 * which carries no input. `testTallyEvery`'s input is all optional, so it runs with no input
 * flag at all.
 */
const testTally = operationOver<object>()(declared.testTally, {
  input: z.strictObject({ atMost: z.number().int().min(0) }),
  result: z.object({ atMost: z.number() }),
  refusals: { set: echoRefusals, codes: [] },
  run: async (_deps, { atMost }) => ({ ok: true, result: { atMost } }),
});

const testTallyEvery = operationOver<object>()(declared.testTallyEvery, {
  input: z.strictObject({ includeHidden: z.boolean().optional() }),
  result: z.object({ includeHidden: z.boolean() }),
  refusals: { set: echoRefusals, codes: [] },
  run: async (_deps, { includeHidden = false }) => ({ ok: true, result: { includeHidden } }),
});

export const tallyOperations = operationTable({ testTally, testTallyEvery });

const testShow = operationOver<object>()(declared.testShow, {
  input: z.strictObject({ value: z.string().min(1), whole: z.boolean().optional() }),
  result: z.object({ value: z.string(), whole: z.boolean() }),
  refusals: { set: echoRefusals, codes: [] },
  run: async (_deps, { value, whole = false }) => ({ ok: true, result: { value, whole } }),
});

export const wordOperations = operationTable({ testShow });
