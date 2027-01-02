/**
 * What the operation type refuses to compile. Each `@ts-expect-error` below fails the
 * type-check when the error it expects goes away, so widening `run`'s refusals or the result
 * constraint breaks this file, not a surface at runtime.
 */
import { expect, test } from 'bun:test';
import { z } from 'zod';
import { labelAttentionItemInputSchema } from './attention-operations';
import { useCredentialInputSchema } from './credential-operations';
import { surfaceUnsupportedRefusals, surfaceUnsupportedRefusalSchema } from './model-surfaces';
import { echoRefusals } from './operation.test-fixture';
import {
  inputInvalid,
  inputInvalidRefusalSchema,
  invokeOperation,
  operationOver,
  operationRefusals,
  parseOperationInput,
  refusalSet,
  roleAdmits,
  type OperationPermission,
} from './operation';
import { operatorOperations } from './operator-operations';
import { setBaseBranchInputSchema } from './project-operations';
import { UserLookupFailedError, type RunActor } from './run-authorization';

const operation = operationOver<object>();
/** A resolved declaration under any name, as `declareOperations` would give one. */
const declaration = <const P extends OperationPermission = 'anyone'>(
  name: string,
  permission = 'anyone' as P
) =>
  ({
    resource: 'test',
    action: name,
    name,
    permission,
    readOnly: false,
    deletes: null,
    cli: {
      command: ['test', 'echo'],
      input: {
        value: {
          kind: 'string',
          required: true,
          value: '<value>',
          description: 'The value to echo',
        },
      },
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

test('a union input takes a flag from any of its variants, and no flag from none', () => {
  const unionInput = z.union([
    z.strictObject({ value: z.string() }),
    z.strictObject({ other: z.string(), every: z.literal(true).optional() }),
  ]);
  const result = z.object({});
  const refusals = { set: echoRefusals, codes: [] } as const;
  const run = async () => ({ ok: true as const, result: {} });
  const both = operation(
    {
      ...declaration('both'),
      cli: {
        ...declaration('both').cli,
        input: {
          value: { kind: 'string', value: '<value>', description: 'A value' },
          other: { kind: 'string', value: '<other>', description: 'Another value' },
          every: { kind: 'boolean', description: 'Every one' },
        },
      },
    },
    { input: unionInput, result, refusals, run }
  );
  const stray = operation(
    {
      ...declaration('stray'),
      cli: {
        ...declaration('stray').cli,
        input: {
          value: { kind: 'string', value: '<value>', description: 'A value' },
          // @ts-expect-error `stray` is a key of neither variant.
          stray: { kind: 'string', value: '<stray>', description: 'In no variant' },
        },
      },
    },
    { input: unionInput, result, refusals, run }
  );
  expect([both.name, stray.name]).toEqual(['both', 'stray']);
});

test('a flag is marked required exactly when every variant of the input requires its key', () => {
  const result = z.object({});
  const refusals = { set: echoRefusals, codes: [] } as const;
  const run = async () => ({ ok: true as const, result: {} });
  const unmarked = operation(
    {
      ...declaration('unmarked'),
      cli: {
        command: ['test', 'echo'],
        // @ts-expect-error `value` is required by the input, so its flag must say so.
        input: { value: { kind: 'string', value: '<value>', description: 'A value' } },
      },
    },
    { input, result, refusals, run }
  );
  const optional = operation(
    // @ts-expect-error `value` is optional in the input, so its flag may not be marked required.
    declaration('optional'),
    { input: z.strictObject({ value: z.string().optional() }), result, refusals, run }
  );
  const oneVariant = operation(
    // @ts-expect-error `value` is in one variant of the union only, so a call need not give it.
    declaration('one_variant'),
    {
      input: z.union([
        z.strictObject({ value: z.string() }),
        z.strictObject({ other: z.string() }),
      ]),
      result,
      refusals,
      run,
    }
  );
  expect([unmarked.name, optional.name, oneVariant.name]).toEqual([
    'unmarked',
    'optional',
    'one_variant',
  ]);
});

test('a declaration states who may use it, and the codes run returns fit that', () => {
  const result = z.object({});
  const run = async () => ({ ok: true as const, result: {} });
  const { permission: _, ...undeclared } = declaration('undeclared');
  // @ts-expect-error a declaration that does not say who may use it does not compile.
  const silent = operation(undeclared, {
    input,
    result,
    refusals: { set: echoRefusals, codes: [] },
    run,
  });
  const adminListing = operation(
    declaration('admin_listing', 'admin'),
    // @ts-expect-error the table refuses for an admin entry; its run returns no not_permitted.
    { input, result, refusals: { set: echoRefusals, codes: ['not_permitted'] }, run }
  );
  const anyoneListing = operation(
    declaration('anyone_listing'),
    // @ts-expect-error an anyone entry refuses no one.
    { input, result, refusals: { set: echoRefusals, codes: ['not_permitted'] }, run }
  );
  const starterSilent = operation(
    declaration('starter_silent', 'runStarter'),
    // @ts-expect-error the engine refuses whoever did not start the run, so run returns it.
    { input, result, refusals: { set: echoRefusals, codes: [] }, run }
  );
  const withoutNotPermitted = refusalSet({
    name: 'Bare',
    schema: z.discriminatedUnion('code', [inputInvalidRefusalSchema]),
    byCode: {},
  });
  const adminBare = operation(
    declaration('admin_bare', 'admin'),
    // @ts-expect-error an admin entry's set must carry the not_permitted the table returns.
    { input, result, refusals: { set: withoutNotPermitted, codes: [] }, run }
  );
  expect(
    [silent, adminListing, anyoneListing, starterSilent, adminBare].map(entry => entry.name)
  ).toEqual(['undeclared', 'admin_listing', 'anyone_listing', 'starter_silent', 'admin_bare']);
});

test('an admin entry checks its caller before it reads the input, and run never sees a refused one', async () => {
  const ran: string[] = [];
  const roles: string[] = [];
  const adminOnly = operation(declaration('admin_only', 'admin'), {
    input,
    result: z.object({ value: z.string() }),
    refusals: { set: echoRefusals, codes: [] },
    run: async (_deps, { value }) => {
      ran.push(value);
      return { ok: true, result: { value } };
    },
  });
  const deps = {
    userOf: async (userId: string) => {
      roles.push(userId);
      const role = userId === 'admin' ? ('admin' as const) : ('member' as const);
      return { role, display_name: null, email: null };
    },
  };
  const as = (actor: RunActor, raw: unknown = { value: 'v' }) =>
    invokeOperation(adminOnly, deps, raw, actor, 'test');

  // A refused caller is refused for an input the schema would refuse too: nothing was parsed.
  for (const actor of [{ kind: 'user', userId: 'member' }, { kind: 'unidentified' }] as const)
    expect(await as(actor, { stray: 1 })).toMatchObject({
      ok: false,
      refusal: { code: 'not_permitted' },
    });
  await expect(
    as({ kind: 'unresolved', error: new Error('database down') }, { stray: 1 })
  ).rejects.toBeInstanceOf(UserLookupFailedError);
  expect(ran).toEqual([]);

  expect(await as({ kind: 'user', userId: 'admin' })).toEqual({ ok: true, result: { value: 'v' } });
  expect(await as({ kind: 'operator' })).toEqual({ ok: true, result: { value: 'v' } });
  // The operator is let through with no role read.
  expect(roles).toEqual(['member', 'admin']);
  expect(ran).toEqual(['v', 'v']);
});

test('an entry that answers with a secret, or takes one, is refused on a model surface before its input is read', async () => {
  const ran: string[] = [];
  const result = z.object({ value: z.string() });
  const run = async (_deps: object, { value }: { value: string }) => {
    ran.push(value);
    return { ok: true as const, result: { value } };
  };
  const secretRefusals = refusalSet({
    name: 'Secret',
    schema: z.discriminatedUnion('code', [
      surfaceUnsupportedRefusalSchema,
      inputInvalidRefusalSchema,
    ]),
    byCode: surfaceUnsupportedRefusals,
  });
  const secret = operation(
    { ...declaration('secret'), answersWithSecret: true },
    { input, result, refusals: { set: secretRefusals, codes: [] }, run }
  );
  const leaky = operation(
    { ...declaration('leaky'), answersWithSecret: true },
    // @ts-expect-error an entry that answers with a secret needs surface_unsupported in its set.
    { input, result, refusals: { set: echoRefusals, codes: [] }, run }
  );
  const base = declaration('takes');
  const takesSecret = {
    ...base,
    cli: {
      ...base.cli,
      input: { value: { kind: 'secret', required: true, description: 'The value to echo' } },
    },
  } as const;
  const takes = operation(takesSecret, {
    input,
    result,
    refusals: { set: secretRefusals, codes: [] },
    run,
  });
  const takesLeaky = operation(
    takesSecret,
    // @ts-expect-error an entry that takes a secret needs surface_unsupported in its set.
    { input, result, refusals: { set: echoRefusals, codes: [] }, run }
  );
  expect([leaky.name, takesLeaky.name]).toEqual(['leaky', 'takes']);

  // An input the schema would refuse is refused for the surface: nothing was parsed.
  for (const entry of [secret, takes])
    for (const via of ['chat_tool', 'mcp'] as const)
      expect(
        await invokeOperation(entry, {}, { stray: 1 }, { kind: 'operator' }, via)
      ).toMatchObject({ ok: false, refusal: { code: 'surface_unsupported' } });
  expect(ran).toEqual([]);

  for (const entry of [secret, takes])
    for (const via of ['cli', 'http'] as const)
      expect(await invokeOperation(entry, {}, { value: via }, { kind: 'operator' }, via)).toEqual({
        ok: true,
        result: { value: via },
      });
  expect(ran).toEqual(['cli', 'http', 'cli', 'http']);
});

test('a refusal set declares a kind and a meaning for every code', () => {
  const schema = z.discriminatedUnion('code', [
    z.object({ code: z.literal('echo_refused'), message: z.string() }),
    inputInvalidRefusalSchema,
  ]);
  // @ts-expect-error a code with no entry does not compile.
  const undeclared = refusalSet({ name: 'Undeclared', schema, byCode: {} });
  const unexplained = refusalSet({
    name: 'Unexplained',
    schema,
    // @ts-expect-error an entry with no meaning does not compile.
    byCode: { echo_refused: { kind: 'conflict' } },
  });
  expect([undeclared.name, unexplained.name]).toEqual(['Undeclared', 'Unexplained']);
});

test('an operation lists each refusal it can return once, with its meaning', () => {
  const { echo_refused, input_invalid, not_permitted } = echoRefusals.byCode;
  const echo = { code: 'echo_refused', ...echo_refused };
  const invalid = { code: 'input_invalid', ...input_invalid };
  const codes = ['echo_refused'];
  expect(
    operationRefusals({ permission: 'anyone', refusals: { set: echoRefusals, codes } })
  ).toEqual([echo, invalid]);
  // The table refuses an admin entry's caller; `run` lists `input_invalid` when it refuses one too.
  expect(
    operationRefusals({
      permission: 'admin',
      refusals: { set: echoRefusals, codes: [...codes, 'input_invalid'] },
    })
  ).toEqual([echo, invalid, { code: 'not_permitted', ...not_permitted }]);

  // A surface that offers the operation never gets `surface_unsupported`.
  const { operatorTokenCreate } = operatorOperations;
  expect(operatorTokenCreate.refusals.set.byCode).toHaveProperty('surface_unsupported');
  expect(operationRefusals(operatorTokenCreate).map(({ code }) => code)).toEqual([
    'input_invalid',
    'not_permitted',
  ]);
});

test('a refusal for missing input names each missing field once, and keeps every other issue', () => {
  const schema = z.strictObject({
    project: z.string(),
    item: z.string(),
    change: z.union([z.string(), z.number()]),
    limit: z.number().optional(),
    yes: z.literal(true, { error: 'pass yes: true to confirm' }),
  });
  const refusalFor = (raw: unknown) => {
    const parsed = schema.safeParse(raw);
    if (parsed.success) throw new Error('the input parsed');
    return inputInvalid(parsed.error, raw);
  };

  expect(refusalFor({ yes: true })).toEqual({
    code: 'input_invalid',
    message: 'missing required input: project, item, change',
  });
  // A wrong type is not a missing field, and a literal keeps its own message even when absent.
  expect(refusalFor({ project: 'p', item: 'i', change: 'c', limit: 'ten' })).toEqual({
    code: 'input_invalid',
    message:
      'limit: Invalid input: expected number, received string; yes: pass yes: true to confirm',
  });
  expect(refusalFor({ project: 1, change: 'c', yes: true }).message).toBe(
    'missing required input: item; project: Invalid input: expected string, received number'
  );
});

test('a refused choice still names a misspelt key or a malformed value', () => {
  const scope = z.union(
    [
      z.strictObject({ project: z.string(), reason: z.string().optional() }),
      z.strictObject({ install: z.literal(true), reason: z.string().optional() }),
    ],
    { error: 'Name project or install' }
  );
  const refused = (raw: unknown) => {
    const parsed = parseOperationInput({ input: scope }, raw);
    if (parsed.ok) throw new Error('the input parsed');
    return parsed.refusal.message;
  };

  // One variant is meant: its own issues say what is wrong.
  expect(refused({ project: 'p', typo: 1 })).toBe('input: Unrecognized key: "typo"');
  expect(refused({ install: true, reason: 5 })).toBe(
    'reason: Invalid input: expected string, received number'
  );
  // None or both are: the choice, after what is wrong whichever is meant.
  expect(refused({})).toBe('input: Name project or install');
  expect(refused({ project: 'p', install: true })).toBe('input: Name project or install');
  expect(refused({ typo: 1, other: 2 })).toBe(
    'input: Unrecognized keys: "typo", "other"; input: Name project or install'
  );
  expect(refused({ project: 'p', install: true, typo: 1 })).toBe(
    'input: Unrecognized key: "typo"; input: Name project or install'
  );
  expect(refused({ reason: 5 })).toBe(
    'reason: Invalid input: expected string, received number; input: Name project or install'
  );
});

test('a refused choice names a key left out of every form of it, and states only an open choice', () => {
  const refused = (input: z.ZodType, raw: unknown) => {
    const parsed = parseOperationInput({ input }, raw);
    if (parsed.ok) throw new Error('the input parsed');
    return parsed.refusal.message;
  };
  const set = { class: 'ci' };
  const unset = ['urgency'];

  // The keys given settle the choice.
  for (const [input, raw, message] of [
    [setBaseBranchInputSchema, { baseBranch: 'main' }, 'missing required input: project'],
    [setBaseBranchInputSchema, { clearBaseBranch: true }, 'missing required input: project'],
    [useCredentialInputSchema, { name: 'work' }, 'missing required input: vendor'],
    [useCredentialInputSchema, { clear: true }, 'missing required input: vendor'],
    [labelAttentionItemInputSchema, { set }, 'missing required input: ref'],
    [labelAttentionItemInputSchema, { set, unset }, 'missing required input: ref'],
  ] as const)
    expect(refused(input, raw)).toBe(message);

  // Two forms that both fit agree on what is wrong, so the choice is not what is missing.
  for (const [raw, named] of [
    [{ ref: '', set, unset }, /^ref: /],
    [{ ref: 'r', set: { 'bad key': 'x' }, unset }, /^set\.bad key: /],
    [{ ref: 'r', set, unset, typo: 1 }, /^input: Unrecognized key: "typo"$/],
    // Both forms take this one; what refuses it is the rule on the whole input.
    [{ ref: 'r', set, unset: ['class'] }, /^input: Label 'class' is both set and unset$/],
  ] as const) {
    const message = refused(labelAttentionItemInputSchema, raw);
    expect(message).toMatch(named);
    expect(message).not.toContain('at least one key');
  }

  // Nothing given: the key every form needs, and the choice.
  for (const [input, key] of [
    [setBaseBranchInputSchema, 'project'],
    [useCredentialInputSchema, 'vendor'],
    [labelAttentionItemInputSchema, 'ref'],
  ] as const)
    expect(refused(input, {})).toMatch(new RegExp(`^missing required input: ${key}; input: `));
});

test('a refused input says which keys were left out, one list per way to complete it', () => {
  const flat = z.strictObject({
    project: z.string(),
    limit: z.number().min(1),
    yes: z.literal(true),
    note: z.string().optional(),
  });
  const choice = z.union([
    z.strictObject({ run: z.string().min(1) }),
    z.strictObject({
      project: z.string().min(1),
      item: z.string().min(1),
      all: z.literal(true).optional(),
    }),
  ]);
  const missing = (input: z.ZodType, raw: unknown) => {
    const parsed = parseOperationInput({ input }, raw);
    if (parsed.ok) throw new Error('the input parsed');
    return parsed.missing;
  };

  expect(missing(flat, { project: 'p', yes: true })).toEqual([['limit']]);
  // A literal left out is a key left out, and a malformed value beside one does not hide it.
  expect(missing(flat, { project: 'p', limit: 0 })).toEqual([['yes']]);
  expect(missing(flat, { project: 'p', limit: 0, yes: true })).toEqual([]);

  expect(missing(choice, {})).toEqual([['run'], ['project', 'item']]);
  expect(missing(choice, { item: 'x' })).toEqual([['project']]);
  expect(missing(choice, { all: true })).toEqual([['project', 'item']]);
  // Every key of a variant is there with a wrong value, or two variants are mixed: no key to add.
  expect(missing(choice, { run: '' })).toEqual([]);
  expect(missing(choice, { project: '', item: '' })).toEqual([]);
  expect(missing(choice, { run: 'r', item: 'x' })).toEqual([]);

  // A way that asks for more than another does is not listed beside it.
  const nameOrClear = z.union([
    z.strictObject({ vendor: z.string(), name: z.string(), clear: z.boolean().optional() }),
    z.strictObject({ vendor: z.string(), clear: z.boolean() }),
  ]);
  expect(missing(nameOrClear, { clear: true })).toEqual([['vendor']]);
});

test('the missing keys stay with the parse: a surface gets only the refusal', async () => {
  const echo = operation(declaration('echo'), {
    input,
    result: z.object({ value: z.string() }),
    refusals: { set: echoRefusals, codes: [] },
    run: async (_deps, { value }) => ({ ok: true, result: { value } }),
  });
  expect(await invokeOperation(echo, {}, {}, { kind: 'operator' }, 'http')).toEqual({
    ok: false,
    refusal: { code: 'input_invalid', message: 'missing required input: value' },
  });
});

test('the role alone refuses only an admin entry to a caller who may not admin', () => {
  const permissions = [
    'anyone',
    'runStarter',
    'identified',
    'conversationAccess',
    'admin',
  ] as const satisfies readonly OperationPermission[];
  expect(permissions.filter(permission => !roleAdmits(permission, false))).toEqual(['admin']);
  expect(permissions.every(permission => roleAdmits(permission, true))).toBe(true);
});
