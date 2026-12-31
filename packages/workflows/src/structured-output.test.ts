// @archon-test-isolated
import { describe, expect, spyOn, test } from 'bun:test';
import Ajv from 'ajv';
import {
  compileOutputSchema,
  validateNodeOutput,
  validateStructuredOutput,
} from './structured-output';
import { withEngineResultSchemas } from './completed-asks';
import { dagNodeSchema } from './schemas';

describe('validateStructuredOutput', () => {
  const schema = {
    type: 'object',
    properties: { summary: { type: 'string' }, count: { type: 'number' } },
    required: ['summary'],
  };

  test('missing required field fails with a root-level error', () => {
    const r = validateStructuredOutput({ count: 2 }, schema);
    expect(r.valid).toBe(false);
    if (r.valid) return;
    expect(r.errors.length).toBeGreaterThan(0);
    expect(r.errors.some(e => e.startsWith('(root):') && e.includes('summary'))).toBe(true);
  });

  test('wrong type fails with a path-scoped error', () => {
    const r = validateStructuredOutput({ summary: 'hi', count: 'two' }, schema);
    expect(r.valid).toBe(false);
    if (r.valid) return;
    expect(r.errors.some(e => e.startsWith('/count'))).toBe(true);
  });

  test('enum violation fails', () => {
    const enumSchema = { type: 'object', properties: { kind: { enum: ['A', 'B'] } } };
    expect(validateStructuredOutput({ kind: 'C' }, enumSchema).valid).toBe(false);
    expect(validateStructuredOutput({ kind: 'A' }, enumSchema).valid).toBe(true);
  });

  test.each([
    { type: 'object', properties: { verdict: { type: 'string' } } },
    { type: 'object', properties: { verdict: { type: 'string' } }, verdict: '...' },
  ])('rejects schema-echo payload %j against a tight contract', echo => {
    const tightSchema = {
      type: 'object',
      properties: { verdict: { type: 'string', enum: ['review', 'skip'] } },
      required: ['verdict'],
    };
    expect(validateStructuredOutput(echo, tightSchema).valid).toBe(false);
    expect(validateStructuredOutput({ verdict: 'review' }, tightSchema).valid).toBe(true);
  });

  test('optional field absent is still valid (additionalProperties not required)', () => {
    expect(validateStructuredOutput({ summary: 'hi' }, schema).valid).toBe(true);
  });

  test('uncompilable schema judges nothing (valid:true) and reports via onCompileError', () => {
    let compileError: string | undefined;
    // `$ref` to a non-existent definition makes ajv.compile throw. The caller
    // (dag-executor) turns this into a node failure — see compileOutputSchema.
    const broken = { type: 'object', properties: { a: { $ref: '#/$defs/missing' } } };
    const r = validateStructuredOutput({ a: 1 }, broken, msg => {
      compileError = msg;
    });
    expect(r.valid).toBe(true);
    expect(compileError).toBeDefined();
  });
});

describe('validateStructuredOutput: reserved metrics key', () => {
  const schema = { type: 'object', properties: { metrics: { type: 'array' } } };
  const count = {
    name: 'factory.prs_merged',
    kind: 'count',
    unit: 'prs',
    value: 7,
    subject: null,
  };
  const errorsFor = (records: unknown[]): string[] => {
    const r = validateStructuredOutput({ metrics: records }, schema);
    return r.valid ? [] : r.errors;
  };

  test('a valid record passes, with legacy and UUID run ids', () => {
    expect(errorsFor([count])).toEqual([]);
    expect(
      errorsFor([
        {
          ...count,
          at: '2026-10-24T10:00:00Z',
          runs: ['0123456789abcdef0123456789abcdef', '01234567-89ab-cdef-0123-456789abcdef'],
          instrument: 'judge@sha256:abc',
          instrument_node: 'judge',
        },
      ])
    ).toEqual([]);
  });

  test.each([
    ['an unknown key', { ...count, prompt: 'secret' }, '/metrics/1'],
    ['a negative count', { ...count, value: -1 }, '/metrics/1/value'],
    ['a bad name', { ...count, name: 'Factory PRs' }, '/metrics/1/name'],
    ['calibrates on a count', { ...count, calibrates: 'factory.prs' }, '/metrics/1'],
    ['a time without an offset', { ...count, at: '2026-10-24T10:00:00' }, '/metrics/1/at'],
    ['a malformed run id', { ...count, runs: ['not-a-run'] }, '/metrics/1/runs/0'],
    [
      'a repeated run id',
      { ...count, runs: ['0123456789abcdef0123456789abcdef', '0123456789abcdef0123456789abcdef'] },
      '/metrics/1/runs',
    ],
  ])('%s fails with a path under /metrics', (_label, record, path) => {
    const errors = errorsFor([count, record]);
    expect(errors.length).toBeGreaterThan(0);
    expect(errors.every(e => e.startsWith(path))).toBe(true);
  });

  test('records may carry dimensions beside them, one entry per record', () => {
    const r = validateStructuredOutput(
      { metrics: [count, count], metric_dimensions: [{}, { route: 'plan', constructor: 'm' }] },
      schema
    );
    expect(r).toEqual({ valid: true });
  });

  test.each([
    ['a key that does not start with a letter', { _route: 'plan' }, '/metric_dimensions/1/_route'],
    ['a key outside [a-z0-9_]', { Route: 'plan' }, '/metric_dimensions/1/Route'],
    [
      'a key over 32 characters',
      { ['k'.repeat(33)]: 'plan' },
      `/metric_dimensions/1/${'k'.repeat(33)}`,
    ],
    // A parsed `__proto__` would be dropped silently, so it is refused.
    ['the key __proto__', JSON.parse('{"__proto__":"plan"}'), '/metric_dimensions/1/__proto__'],
    ['a value over 64 characters', { route: 'x'.repeat(65) }, '/metric_dimensions/1/route'],
    ['a value with free text', { route: 'the plan' }, '/metric_dimensions/1/route'],
    [
      'more than 8 dimensions',
      Object.fromEntries(Array.from({ length: 9 }, (_, i) => [`k${String(i)}`, 'v'])),
      '/metric_dimensions/1',
    ],
  ])('a dimension with %s fails with its path', (_label, dimensions, path) => {
    const r = validateStructuredOutput(
      { metrics: [count, count], metric_dimensions: [{}, dimensions] },
      schema
    );
    const errors = r.valid ? [] : r.errors;
    expect(errors.length).toBeGreaterThan(0);
    expect(errors.every(e => e.startsWith(path))).toBe(true);
  });

  // Dimensions sit beside the records: a strict reader from before them must still read every record.
  test('a record carrying its own dimensions fails', () => {
    expect(errorsFor([{ ...count, dimensions: { route: 'plan' } }])).toEqual([
      expect.stringMatching(/^\/metrics\/0: /),
    ]);
  });

  test('dimensions that do not match the records one for one fail', () => {
    const r = validateStructuredOutput(
      { metrics: [count, count], metric_dimensions: [{}] },
      schema
    );
    expect(r.valid ? [] : r.errors).toEqual([
      '/metric_dimensions: must hold one entry per record in metrics',
    ]);
  });

  test('a score may name the metric it calibrates', () => {
    expect(
      errorsFor([{ ...count, kind: 'score', unit: 'ratio', value: 1, calibrates: 'a.b' }])
    ).toEqual([]);
  });

  test('an output with no metrics key is unaffected', () => {
    expect(validateStructuredOutput({ other: [{ value: -1 }] }, { type: 'object' }).valid).toBe(
      true
    );
  });
});

describe('compileOutputSchema', () => {
  test('returns null for a compilable schema', () => {
    expect(
      compileOutputSchema({
        type: 'object',
        properties: { ready: { type: 'boolean' } },
        required: ['ready'],
      })
    ).toBeNull();
  });

  test('returns the ajv message for a schema it rejects', () => {
    const message = compileOutputSchema({
      type: 'object',
      properties: { a: { $ref: '#/$defs/missing' } },
    });
    expect(message).not.toBeNull();
    expect(message).toContain('missing');
  });

  test('tolerated dialect annotations still compile (ajv strict: false)', () => {
    // Unknown keyword + unknown format: ignored, not rejected — an author schema
    // carrying these must keep loading.
    expect(
      compileOutputSchema({
        type: 'object',
        title: 'Result',
        properties: { when: { type: 'string', format: 'not-a-known-format' } },
        'x-archon-note': 'annotation',
      })
    ).toBeNull();
  });

  test('a compiled schema is reused by validateStructuredOutput', () => {
    const schema = {
      type: 'object',
      properties: { n: { type: 'number' } },
      required: ['n'],
    };
    expect(compileOutputSchema(schema)).toBeNull();

    let compileError: string | undefined;
    const ok = validateStructuredOutput({ n: 1 }, schema, msg => {
      compileError = msg;
    });
    const bad = validateStructuredOutput({ n: 'one' }, schema);
    expect(compileError).toBeUndefined();
    expect(ok.valid).toBe(true);
    expect(bad.valid).toBe(false);
  });

  test('an equivalent schema object declaring the same $id still compiles', () => {
    // The loader compiles a node's schema, then the executor compiles the object
    // that reached it (a re-parse of the file, or an include-expanded clone). Both
    // must succeed: a `$id` left registered process-wide would make the second one
    // throw `schema with key or id ... already exists`, and a compile failure is
    // now fatal.
    const first = { $id: 'https://example.test/result.json', type: 'object' };
    const second = { $id: 'https://example.test/result.json', type: 'object' };
    expect(compileOutputSchema(first)).toBeNull();
    expect(compileOutputSchema(second)).toBeNull();
    expect(validateStructuredOutput({ any: true }, second).valid).toBe(true);
  });
});

describe('compileOutputSchema compile cache', () => {
  test('equal schemas that are distinct objects compile once', () => {
    // Include expansion and re-discovery hand the loader and the executor equal
    // schemas as new objects; the cache keys on content so ajv compiles once.
    const compile = spyOn(Ajv.prototype, 'compile');
    try {
      const shape = () => ({
        type: 'object',
        properties: { clone: { type: 'string' } },
        required: ['clone'],
      });
      expect(compileOutputSchema(shape())).toBeNull();
      expect(compileOutputSchema(shape())).toBeNull();
      expect(validateStructuredOutput({ clone: 1 }, shape()).valid).toBe(false);
      expect(compile).toHaveBeenCalledTimes(1);
    } finally {
      compile.mockRestore();
    }
  });

  test('a broken schema reports its error on every call', () => {
    const broken = () => ({ type: 'object', properties: { a: { $ref: '#/$defs/gone' } } });
    const first = compileOutputSchema(broken());
    expect(first).not.toBeNull();
    expect(compileOutputSchema(broken())).toBe(first);
    const errors: string[] = [];
    validateStructuredOutput({ a: 1 }, broken(), message => errors.push(message));
    expect(errors).toEqual([first as string]);
  });
});

describe('compileOutputSchema registry hygiene', () => {
  test('a failed compile does not leave its $id registered for the next attempt', () => {
    // ajv registers `$id` before resolving references, so the dangling `$ref` throws
    // with the id already in the registry. The author's corrected schema, a distinct
    // object with the same `$id`, must then get a clean compile rather than
    // "schema with key or id ... already exists".
    const broken = {
      $id: 'https://example.test/broken.json',
      type: 'object',
      properties: { a: { $ref: '#/$defs/missing' } },
    };
    const fixed = {
      $id: 'https://example.test/broken.json',
      type: 'object',
      properties: { a: { type: 'string' } },
    };
    expect(compileOutputSchema(broken)).toContain("can't resolve reference");
    expect(compileOutputSchema(fixed)).toBeNull();
    expect(validateStructuredOutput({ a: 'x' }, fixed).valid).toBe(true);
  });
});

describe('validateNodeOutput: engine asks', () => {
  const node = dagNodeSchema.parse({
    id: 'decide',
    prompt: 'decide',
    output_format: { type: 'object', properties: { asks: { type: 'array' } } },
  });
  const [declaring] = withEngineResultSchemas({
    nodes: [node],
    returns: 'decide',
    result: { asks: 'asks' },
  }).nodes;
  if (declaring === undefined || declaring.kind === 'include' || node.kind === 'include')
    throw new Error('Expected the agent node');
  const option = (id: string) => ({ id, does: 'd', cost: 'c' });
  const output = (ids: string[], recommended: string) => ({
    asks: [
      {
        question: 'Which way?',
        context: 'Nothing settles it.',
        options: ids.map(option),
        recommendation: { option: recommended, why: 'w' },
        artifacts: [],
      },
    ],
  });

  test('names every broken rule at once, so one correction can fix them all', () => {
    expect(validateNodeOutput(declaring, output(['csv', 'csv', 'other'], 'xml'))).toEqual({
      valid: false,
      errors: [
        "/asks: [0].options[1].id 'csv' is declared more than once",
        "/asks: [0].options[2].id 'other' is reserved for an answer in the operator's own words; remove this option",
        "/asks: [0].recommendation.option names 'xml', which is not one of the ask's options",
      ],
    });
    expect(validateNodeOutput(declaring, output(['csv', 'json'], 'csv'))).toEqual({ valid: true });
  });

  test('refuses too few options', () => {
    expect(validateNodeOutput(declaring, output(['csv'], 'csv')).valid).toBe(false);
  });

  test("leaves an author's own property named asks alone", () => {
    expect(validateNodeOutput(node, output(['csv', 'other'], 'xml'))).toEqual({ valid: true });
  });
});
