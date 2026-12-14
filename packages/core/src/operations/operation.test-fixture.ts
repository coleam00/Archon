/**
 * A throwaway operation table for the surfaces' tests: one entry, `echo`, defined here and
 * nowhere else. A surface that serves it with no code of its own for it proves that a new
 * operator operation gets its CLI command and HTTP route from its entry alone.
 */
import { z } from 'zod';
import { inputInvalidRefusalSchema, operationOver, operationTable, refusalSet } from './operation';
import { notPermittedRefusalSchema } from './run-authorization';

export const echoRefusals = refusalSet({
  name: 'EchoRefusal',
  schema: z.discriminatedUnion('code', [
    z.object({ code: z.literal('echo_refused'), message: z.string() }),
    notPermittedRefusalSchema,
    inputInvalidRefusalSchema,
  ]),
  kinds: { echo_refused: 'conflict', not_permitted: 'forbidden', input_invalid: 'invalid' },
  described: {
    conflict: 'The echo refused this value',
    forbidden: 'Only the operator or an admin may',
    invalid: 'The input does not fit',
  },
});

const echo = operationOver<object>()(
  {
    name: 'echo',
    permission: 'anyone',
    cli: {
      command: ['test', 'echo'],
      input: {
        value: { kind: 'string', value: '<value>', description: 'The value to echo' },
        times: { kind: 'integer', value: '<n>', description: 'How many times to echo it' },
        tag: { kind: 'pairs', value: '<k=v>', description: 'A tag to echo; repeatable' },
      },
      usage:
        'Usage: archon test echo --value <value> [--times <n>] [--tag <k=v>]... | --data-file <path|->',
    },
    http: {
      method: 'post',
      path: '/api/test/echo',
      summary: 'Echo a value',
      names: { input: 'EchoBody', result: 'EchoResponse' },
      failure: 'Failed to echo',
    },
  },
  {
    input: z.strictObject({
      value: z.string().min(1),
      times: z.number().int().min(1).optional(),
      tag: z.record(z.string(), z.string()).optional(),
    }),
    result: z.object({ value: z.string(), tag: z.record(z.string(), z.string()).optional() }),
    refusals: { set: echoRefusals, codes: ['echo_refused'] },
    run: async (_deps, { value, times = 1, tag }) =>
      value === 'no'
        ? echoRefusals.refuse({ code: 'echo_refused', message: `The echo refuses '${value}'.` })
        : {
            ok: true,
            result: { value: value.repeat(times), ...(tag === undefined ? {} : { tag }) },
          },
  }
);

export const echoOperations = operationTable({ echo });

/** The http address every `tally` fixture shares but its path. */
const tallyHttp = (path: string) =>
  ({
    method: 'post',
    path,
    summary: 'Tally',
    names: { input: `${path}Body`, result: `${path}Response` },
    failure: 'Failed to tally',
  }) as const;

/**
 * Two operations on one command, as `isolation cleanup` has: `tally` selected by its number
 * flag `--at-most` (or `--data-file`), `tallyEvery` by its mode flag `--every`, which carries
 * no input. `tallyEvery`'s input is all optional, so it runs with no input flag at all.
 */
const tally = operationOver<object>()(
  {
    name: 'tally',
    permission: 'anyone',
    cli: {
      command: ['test', 'tally'],
      input: { atMost: { kind: 'integer', value: '<n>', description: 'The most to tally' } },
      selectedBy: 'atMost',
      usage: 'Usage: archon test tally --at-most <n> | --data-file <path|->',
    },
    http: tallyHttp('/api/test/tally'),
  },
  {
    input: z.strictObject({ atMost: z.number().int().min(0) }),
    result: z.object({ atMost: z.number() }),
    refusals: { set: echoRefusals, codes: [] },
    run: async (_deps, { atMost }) => ({ ok: true, result: { atMost } }),
  }
);

const tallyEvery = operationOver<object>()(
  {
    name: 'tallyEvery',
    permission: 'anyone',
    cli: {
      command: ['test', 'tally'],
      modeFlag: { flag: 'every', description: 'Tally every item' },
      input: { includeHidden: { kind: 'boolean', description: 'Count hidden items too' } },
      usage: 'Usage: archon test tally --every [--include-hidden]',
    },
    http: tallyHttp('/api/test/tally/every'),
  },
  {
    input: z.strictObject({ includeHidden: z.boolean().optional() }),
    result: z.object({ includeHidden: z.boolean() }),
    refusals: { set: echoRefusals, codes: [] },
    run: async (_deps, { includeHidden = false }) => ({ ok: true, result: { includeHidden } }),
  }
);

export const tallyOperations = operationTable({ tally, tallyEvery });
