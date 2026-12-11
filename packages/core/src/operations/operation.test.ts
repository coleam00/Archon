/**
 * What the operation type refuses to compile. Each `@ts-expect-error` below fails the
 * type-check when the error it expects goes away, so widening `run`'s refusals or the result
 * constraint breaks this file, not a surface at runtime.
 */
import { expect, test } from 'bun:test';
import { z } from 'zod';
import { echoRefusals } from './operation.test-fixture';
import { operationOver } from './operation';

const operation = operationOver<object>();
const declaration = (name: string) =>
  ({
    name,
    cli: {
      command: ['test', 'echo'],
      input: { value: { kind: 'string', value: '<value>', description: 'The value to echo' } },
      usage: '',
    },
    http: {
      method: 'post',
      path: '/api/test/echo',
      summary: '',
      names: { input: 'EchoBody', result: 'EchoResponse' },
      failure: '',
    },
  }) as const;
const input = z.strictObject({ value: z.string() });

test('an operation returns only the refusals it declares, and an object result without ok', () => {
  const declaresNone = operation(declaration('declares_none'), {
    input,
    result: z.object({ value: z.string() }),
    refusals: { set: echoRefusals, codes: [] },
    // @ts-expect-error echo_refused is in the set, but this operation does not declare it.
    run: async () => echoRefusals.refuse({ code: 'echo_refused', message: 'no' }),
  });
  const scalar = operation(declaration('scalar'), {
    input,
    // @ts-expect-error the CLI prints a result flat beside `ok`, so it must be an object.
    result: z.number(),
    refusals: { set: echoRefusals, codes: [] },
    run: async () => {
      throw new Error('never run');
    },
  });
  const withOk = operation(declaration('with_ok'), {
    input,
    // @ts-expect-error a result's own `ok` would collide with the envelope's.
    result: z.object({ ok: z.boolean() }),
    refusals: { set: echoRefusals, codes: [] },
    run: async () => {
      throw new Error('never run');
    },
  });
  expect([declaresNone.name, scalar.name, withOk.name]).toEqual([
    'declares_none',
    'scalar',
    'with_ok',
  ]);
});
