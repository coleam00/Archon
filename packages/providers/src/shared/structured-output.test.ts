import { describe, expect, test } from 'bun:test';
import Ajv from 'ajv';
import {
  normalizeJsonSchemaForOpenAiStrict,
  findPreparedStrictSchemaIssues,
} from '@archon/provider-contract';
import {
  augmentPromptForJsonSchema,
  tryParseStructuredOutput,
  hasOpenAdditionalProperties,
} from './structured-output';

describe('augmentPromptForJsonSchema', () => {
  test('appends schema and JSON-only instruction', () => {
    const out = augmentPromptForJsonSchema('Summarise this text.', {
      type: 'object',
      properties: { title: { type: 'string' } },
      required: ['title'],
    });
    expect(out).toContain('Summarise this text.');
    expect(out).toContain('CRITICAL: Respond with ONLY a JSON object');
    expect(out).toContain('No markdown code fences');
    expect(out).toContain('"title"');
  });
});

describe('tryParseStructuredOutput', () => {
  test('returns the parsed object for clean JSON', () => {
    expect(tryParseStructuredOutput('{"a":1,"b":"two"}')).toEqual({ a: 1, b: 'two' });
  });

  test('returns undefined for a top-level array (contract is a JSON object)', () => {
    // output_format is always an object schema and the augmentation asks for an
    // object; a top-level array is not valid structured output (object-only
    // contract, consistent across all parse tiers).
    expect(tryParseStructuredOutput('[1,2,3]')).toBeUndefined();
  });

  test('strips ```json fences', () => {
    const input = '```json\n{"verdict":"ok"}\n```';
    expect(tryParseStructuredOutput(input)).toEqual({ verdict: 'ok' });
  });

  test('strips bare ``` fences', () => {
    const input = '```\n{"verdict":"ok"}\n```';
    expect(tryParseStructuredOutput(input)).toEqual({ verdict: 'ok' });
  });

  test('strips leading and trailing whitespace', () => {
    expect(tryParseStructuredOutput('   \n  {"x":42}  \n  ')).toEqual({ x: 42 });
  });

  test('recovers via forward scan when prose precedes the JSON', () => {
    const input = `Let me think this through...

After careful evaluation, here is the JSON:

{"verdict":"ok","reason":"clean"}`;
    expect(tryParseStructuredOutput(input)).toEqual({ verdict: 'ok', reason: 'clean' });
  });

  test('forward scan handles fence-wrapped JSON with preamble', () => {
    // Fence strip runs first; preamble before the fence remains, then tier 2
    // forward-scans for the first `{` past the leftover prose.
    const input = `Let me think...

\`\`\`json
{"v":"yes"}
\`\`\``;
    expect(tryParseStructuredOutput(input)).toEqual({ v: 'yes' });
  });

  test('forward scan keeps a `{` inside a string value', () => {
    const input = 'Brief preamble with no braces.\n{"key":"value with { inside","ok":true}';
    expect(tryParseStructuredOutput(input)).toEqual({ key: 'value with { inside', ok: true });
  });

  test('keeps backticks inside string values (fences are stripped only at the edges)', () => {
    expect(tryParseStructuredOutput('{"code":"run `npm test`"}')).toEqual({
      code: 'run `npm test`',
    });
  });

  test('returns undefined for empty input', () => {
    expect(tryParseStructuredOutput('')).toBeUndefined();
    expect(tryParseStructuredOutput('   \n  ')).toBeUndefined();
  });

  test('returns undefined for invalid JSON', () => {
    expect(tryParseStructuredOutput('{not valid')).toBeUndefined();
    expect(tryParseStructuredOutput('prose only, no JSON anywhere')).toBeUndefined();
  });

  test('returns undefined for bare primitives that parse cleanly', () => {
    // Schema augmentation always asks for an object; primitives are not
    // "structured output" and must not satisfy the contract.
    expect(tryParseStructuredOutput('null')).toBeUndefined();
    expect(tryParseStructuredOutput('42')).toBeUndefined();
    expect(tryParseStructuredOutput('"plain string"')).toBeUndefined();
    expect(tryParseStructuredOutput('true')).toBeUndefined();
    expect(tryParseStructuredOutput('false')).toBeUndefined();
  });

  test('returns undefined when forward scan finds no parseable JSON', () => {
    // First `{` is at index > 0 but what follows is not valid JSON either.
    expect(tryParseStructuredOutput('prose with stray { brace and no closer')).toBeUndefined();
  });

  // Tier 3: jsonrepair structural recovery (issue #1849 / structured-output plan)
  test('tier 3 repairs trailing commas', () => {
    expect(tryParseStructuredOutput('{"a":1,"b":2,}')).toEqual({ a: 1, b: 2 });
  });

  test('tier 3 repairs single-quoted keys and values', () => {
    expect(tryParseStructuredOutput("{'verdict':'ok'}")).toEqual({ verdict: 'ok' });
  });

  test('tier 3 repairs a max_tokens-truncated tail', () => {
    // Response cut mid-object by a token cap — jsonrepair closes the structure.
    expect(tryParseStructuredOutput('{"summary":"done","items":["a","b"')).toEqual({
      summary: 'done',
      items: ['a', 'b'],
    });
  });

  test('tier 3 rejects a valid object followed by trailing prose (no bogus array)', () => {
    // jsonrepair would coerce `{...}\nprose` into `[{...}, "prose"]`; the object-only
    // gate rejects that so the result degrades cleanly instead of surfacing an array.
    expect(
      tryParseStructuredOutput('Here is the JSON:\n{"ok":true}\nHope this helps!')
    ).toBeUndefined();
  });
});

describe('one-level conditional schemas', () => {
  const parent = {
    type: 'object',
    properties: { status: { type: 'string' }, message: { type: 'string' } },
    required: ['status', 'message'],
  };

  test.each(['oneOf', 'anyOf'])(
    '%s preserves self-contained branches with nested objects and arrays',
    keyword => {
      const schema = {
        type: 'object',
        properties: {
          decisions: {
            type: 'array',
            items: {
              [keyword]: [
                {
                  type: 'object',
                  properties: {
                    status: { const: 'success' },
                    refs: { type: 'array', items: { type: 'string' } },
                  },
                  required: ['status', 'refs'],
                },
                {
                  type: 'object',
                  properties: {
                    status: { const: 'blocked' },
                    detail: {
                      type: 'object',
                      properties: { reason: { type: 'string' } },
                      required: ['reason'],
                    },
                  },
                  required: ['status', 'detail'],
                },
              ],
            },
          },
        },
        required: ['decisions'],
      };
      const before = structuredClone(schema);
      const prepared = normalizeJsonSchemaForOpenAiStrict(schema);
      const ajv = new Ajv({ strict: false });
      const authored = ajv.compile(schema);
      const outgoing = ajv.compile(prepared);
      for (const decision of [
        { status: 'success', refs: ['issue-1'] },
        { status: 'blocked', detail: { reason: 'Need access' } },
      ]) {
        const answer = { decisions: [decision] };
        expect(authored(answer)).toBe(true);
        expect(outgoing(answer)).toBe(true);
      }
      for (const decision of [
        { status: 'success' },
        { status: 'success', refs: [1] },
        { status: 'blocked', detail: {} },
        { status: 'blocked', detail: { reason: 'Need access', extra: true } },
        { status: 'unknown', refs: [] },
        { status: 'success', refs: [], detail: { reason: 'Extra field' } },
      ])
        expect(outgoing({ decisions: [decision] })).toBe(false);
      expect(findPreparedStrictSchemaIssues(schema)).toEqual([]);
      expect(normalizeJsonSchemaForOpenAiStrict(prepared)).toEqual(prepared);
      expect(schema).toEqual(before);
    }
  );

  test.each(['oneOf', 'anyOf'])(
    '%s still refuses array intersections without enclosing object properties',
    keyword => {
      const schema = {
        type: 'array',
        items: { properties: { a: {} }, required: ['a'] },
        [keyword]: [{ items: { properties: { b: {} }, required: ['b'] } }],
      };
      expect(new Ajv({ strict: false }).compile(schema)([{ a: 1, b: 2 }])).toBe(true);
      expect(() => normalizeJsonSchemaForOpenAiStrict(schema)).toThrow('output_format.items');
    }
  );

  for (const keyword of ['oneOf', 'anyOf']) {
    test(`${keyword} preserves valid answers, branch rules and strict closure`, () => {
      const branch = (status: string) => ({
        properties: { status: { const: status } },
        required: ['status'],
      });
      const schema = {
        ...parent,
        [keyword]: [branch('success'), branch('blocked')],
      };
      const before = structuredClone(schema);
      const prepared = normalizeJsonSchemaForOpenAiStrict(schema);
      const ajv = new Ajv({ strict: false });
      const authored = ajv.compile(schema);
      const outgoing = ajv.compile(prepared);
      for (const answer of [
        { status: 'success', message: 'Finished' },
        { status: 'blocked', message: 'Need access' },
      ]) {
        expect(authored(answer)).toBe(true);
        expect(outgoing(answer)).toBe(true);
      }
      for (const answer of [
        { status: 'success' },
        { message: 'Finished' },
        { status: 'unknown', message: 'Finished' },
        { status: 'success', message: 'Finished', extra: true },
      ])
        expect(outgoing(answer)).toBe(false);
      expect(prepared).toHaveProperty(keyword);
      expect(findPreparedStrictSchemaIssues(schema)).toEqual([]);
      expect(normalizeJsonSchemaForOpenAiStrict(prepared)).toEqual(prepared);
      expect(schema).toEqual(before);
    });
  }

  test.each(['oneOf', 'anyOf', 'allOf'])(
    '%s refuses implicit nested object intersections',
    keyword => {
      for (const location of ['parent', 'branch']) {
        for (const properties of [{ a: true }, {}]) {
          const nested = { properties, required: Object.keys(properties) };
          const schema = {
            properties: { payload: location === 'parent' ? nested : {} },
            required: ['payload'],
            [keyword]: [{ properties: { payload: location === 'branch' ? nested : {} } }],
          };
          expect(new Ajv({ strict: false }).compile(schema)({ payload: { a: 1, b: 2 } })).toBe(
            true
          );
          expect(findPreparedStrictSchemaIssues(schema)).toEqual([
            expect.objectContaining({ kind: 'unsupported-conversion' }),
          ]);
          expect(() => normalizeJsonSchemaForOpenAiStrict(schema)).toThrow('output_format');
        }
      }
    }
  );

  test.each(['oneOf', 'anyOf', 'allOf'])(
    '%s refuses boolean-only nested property maps',
    keyword => {
      const schema = {
        properties: { payload: { properties: { a: true }, required: ['a'] } },
        required: ['payload'],
        [keyword]: [{ properties: { payload: { properties: { b: true }, required: ['b'] } } }],
      };
      expect(new Ajv({ strict: false }).compile(schema)({ payload: { a: 1, b: 2 } })).toBe(true);
      expect(findPreparedStrictSchemaIssues(schema)).toEqual([
        expect.objectContaining({ kind: 'unsupported-conversion' }),
      ]);
    }
  );

  test.each([
    ['allOf', [{ properties: { status: { const: 'success' } } }]],
    ['dependentRequired', { status: ['message'] }],
    ['dependentSchemas', { status: true }],
    ['dependentSchemas', { status: false }],
    ['dependentSchemas', { status: {} }],
    ['dependentSchemas', {}],
  ] as const)('refuses strict-mode keyword %s by presence', (keyword, value) => {
    for (const [schema, path] of [
      [{ ...parent, [keyword]: value }, `output_format.${keyword}`],
      [
        { ...parent, properties: { ...parent.properties, status: { [keyword]: value } } },
        `output_format.properties.status.${keyword}`,
      ],
      [
        { ...parent, anyOf: [{ properties: { status: {} }, [keyword]: value }] },
        `output_format.anyOf[0].${keyword}`,
      ],
    ] as const) {
      expect(() => normalizeJsonSchemaForOpenAiStrict(schema)).toThrow(path);
      expect(findPreparedStrictSchemaIssues(schema)).toEqual([
        expect.objectContaining({
          kind: 'unsupported-conversion',
          message: expect.stringContaining(path),
        }),
      ]);
    }
  });

  test('keeps oneOf exclusivity and optional fields', () => {
    const schema = {
      ...parent,
      required: ['status'],
      oneOf: [
        { properties: { status: { const: 'success' } } },
        { properties: { status: { enum: ['success', 'blocked'] } } },
      ],
    };
    const prepared = normalizeJsonSchemaForOpenAiStrict(schema);
    const validate = new Ajv({ strict: false }).compile(prepared);
    expect(validate({ status: 'success', message: 'Finished' })).toBe(false);
    expect(validate({ status: 'blocked' })).toBe(true);
    expect(findPreparedStrictSchemaIssues(schema)).toContainEqual(
      expect.objectContaining({ kind: 'missing-required', missing: ['message'] })
    );
  });

  const unsupported: [string, Record<string, unknown>][] = [
    [
      'output_format.oneOf[0].properties.detail',
      { ...parent, oneOf: [{ properties: { detail: {} } }] },
    ],
    [
      'output_format.oneOf[0].required',
      { ...parent, oneOf: [{ properties: {}, required: ['detail'] }] },
    ],
    ...[false, { type: 'string' }].map<[string, Record<string, unknown>]>(additionalProperties => [
      'output_format.oneOf[0].additionalProperties',
      { ...parent, oneOf: [{ properties: { status: {} }, additionalProperties }] },
    ]),
    ['output_format.oneOf[0].$ref', { ...parent, oneOf: [{ $ref: '#/$defs/Branch' }] }],
    ['output_format.oneOf[0].anyOf', { ...parent, oneOf: [{ anyOf: [{ properties: {} }] }] }],
    [
      'output_format.properties.payload.type',
      {
        properties: { payload: { type: 'object', properties: { value: {} } } },
        anyOf: [{ properties: { payload: { properties: {} } } }],
      },
    ],
    [
      'output_format.allOf',
      {
        type: 'array',
        items: { properties: { a: {} }, required: ['a'] },
        allOf: [{ items: { properties: { b: {} }, required: ['b'] } }],
      },
    ],
    ['output_format.allOf', { allOf: [{ properties: { a: {} } }, { properties: { b: {} } }] }],
    ...['dependencies', 'dependentSchemas'].map<[string, Record<string, unknown>]>(keyword => [
      `output_format.${keyword}${keyword === 'dependencies' ? '.status' : ''}`,
      { ...parent, [keyword]: { status: { properties: {} } } },
    ]),
    ...['if', 'then', 'else', 'not', 'contains', 'unevaluatedItems'].map<
      [string, Record<string, unknown>]
    >(keyword => [`output_format.${keyword}`, { ...parent, [keyword]: { properties: {} } }]),
    ...['$id', '$anchor', '$dynamicAnchor'].map<[string, Record<string, unknown>]>(keyword => [
      `output_format.properties.message.${keyword}`,
      {
        ...parent,
        properties: { ...parent.properties, message: { type: 'string', [keyword]: 'name' } },
        oneOf: [{ properties: {} }],
      },
    ]),
  ];
  test.each(unsupported)('refuses %s with a supported alternative', (path, schema) => {
    expect(() => normalizeJsonSchemaForOpenAiStrict(schema)).toThrow(path);
    expect(findPreparedStrictSchemaIssues(schema)).toEqual([
      expect.objectContaining({
        kind: 'unsupported-conversion',
        message: expect.stringContaining('complete inline'),
      }),
    ]);
  });

  test('refuses authored-valid array intersections and overlapping selectors', () => {
    const left = { properties: { a: { type: 'string' } }, required: ['a'] };
    const right = { properties: { b: { type: 'string' } }, required: ['b'] };
    for (const schema of [
      { type: 'array', items: left, allOf: [{ items: right }] },
      { type: 'array', items: left, contains: right },
    ]) {
      expect(new Ajv({ strict: false }).compile(schema)([{ a: 'a', b: 'b' }])).toBe(true);
      expect(findPreparedStrictSchemaIssues(schema)).toContainEqual(
        expect.objectContaining({ kind: 'unsupported-conversion' })
      );
    }
  });

  test('refuses every unsupported composition edge before closure', () => {
    for (const location of ['parent', 'branch', 'property']) {
      for (const constraint of [
        { $ref: '#/resource' },
        { $dynamicRef: '#/resource' },
        { $recursiveRef: '#' },
        { $id: 'resource.json' },
        { $anchor: 'resource' },
        { $dynamicAnchor: 'resource' },
        { patternProperties: { key: {} } },
        { unevaluatedProperties: false },
        { items: {} },
        { prefixItems: [{}] },
        { additionalItems: {} },
        { contains: {} },
        { unevaluatedItems: {} },
        { dependencies: { status: {} } },
        { dependentSchemas: { status: {} } },
        { if: {} },
        { then: {} },
        { else: {} },
        { not: {} },
      ]) {
        const branch = { properties: { status: {} } };
        const schema =
          location === 'parent'
            ? { ...parent, ...constraint, oneOf: [branch] }
            : location === 'branch'
              ? { ...parent, oneOf: [{ ...branch, ...constraint }] }
              : {
                  ...parent,
                  properties: { ...parent.properties, status: constraint },
                  oneOf: [branch],
                };
        expect(() => normalizeJsonSchemaForOpenAiStrict(schema)).toThrow('output_format');
      }
    }
    for (const schema of [
      { ...parent, oneOf: [{}], anyOf: [{}] },
      { type: 'object', oneOf: [{ properties: {} }] },
      { ...parent, oneOf: [{ type: 'object' }] },
      { ...parent, oneOf: [{ required: ['status'] }] },
      { ...parent, oneOf: [{ properties: { status: { type: 'object', properties: {} } } }] },
    ])
      expect(() => normalizeJsonSchemaForOpenAiStrict(schema)).toThrow('complete inline');
  });

  test('preserves complete closed branches and independent positional item maps', () => {
    const schema = { ...parent, oneOf: [{ ...parent, additionalProperties: false }] };
    expect(normalizeJsonSchemaForOpenAiStrict(schema)).toEqual({
      ...schema,
      additionalProperties: false,
    });
    const first = { properties: { a: {} }, required: ['a'] };
    const second = { properties: { b: {} }, required: ['b'] };
    const prepared = normalizeJsonSchemaForOpenAiStrict({
      items: [first],
      additionalItems: second,
    });
    const validate = new Ajv({ strict: false }).compile(prepared);
    expect(validate([{ a: 1 }, { b: 2 }])).toBe(true);
    expect(validate([{ b: 1 }])).toBe(false);
  });

  test('ignores annotation data and property names that resemble schema keywords', () => {
    const schema = {
      properties: {
        properties: { type: 'string' },
        not: { type: 'string' },
        allOf: { type: 'string' },
        dependentRequired: { type: 'string' },
        dependentSchemas: { type: 'string' },
      },
      required: ['properties', 'not', 'allOf', 'dependentRequired', 'dependentSchemas'],
      default: {
        if: {},
        allOf: [],
        dependentRequired: {},
        dependentSchemas: {},
        properties: { anyOf: [] },
      },
      oneOf: [{ properties: { not: { const: 'value' } } }],
    };
    const prepared = normalizeJsonSchemaForOpenAiStrict(schema);
    expect(prepared.default).toEqual(schema.default);
    expect(prepared.properties).toEqual(schema.properties);
    expect(findPreparedStrictSchemaIssues(schema)).toEqual([]);
  });
});

describe('normalizeJsonSchemaForOpenAiStrict', () => {
  test('adds additionalProperties:false to a top-level object schema', () => {
    const out = normalizeJsonSchemaForOpenAiStrict({
      type: 'object',
      properties: { a: { type: 'string' } },
      required: ['a'],
    }) as Record<string, unknown>;
    expect(out.additionalProperties).toBe(false);
  });

  test('recurses into nested object properties', () => {
    const out = normalizeJsonSchemaForOpenAiStrict({
      type: 'object',
      properties: {
        nested: { type: 'object', properties: { b: { type: 'number' } } },
      },
    }) as { additionalProperties: unknown; properties: { nested: Record<string, unknown> } };
    expect(out.additionalProperties).toBe(false);
    expect(out.properties.nested.additionalProperties).toBe(false);
  });

  test('recurses into array items', () => {
    const out = normalizeJsonSchemaForOpenAiStrict({
      type: 'array',
      items: { type: 'object', properties: { c: { type: 'string' } } },
    }) as { items: Record<string, unknown> };
    expect(out.items.additionalProperties).toBe(false);
  });

  test('recurses into anyOf and $defs composition', () => {
    const out = normalizeJsonSchemaForOpenAiStrict({
      $defs: { Foo: { type: 'object', properties: { x: { type: 'string' } } } },
      anyOf: [{ type: 'object', properties: { y: { type: 'string' } } }],
    }) as {
      $defs: { Foo: Record<string, unknown> };
      anyOf: Record<string, unknown>[];
    };
    expect(out.$defs.Foo.additionalProperties).toBe(false);
    expect(out.anyOf[0].additionalProperties).toBe(false);
  });

  test('treats a schema with properties but no explicit type as an object', () => {
    const out = normalizeJsonSchemaForOpenAiStrict({
      properties: { a: { type: 'string' } },
    }) as Record<string, unknown>;
    expect(out.additionalProperties).toBe(false);
  });

  test('handles a type union that includes object', () => {
    const out = normalizeJsonSchemaForOpenAiStrict({
      type: ['object', 'null'],
      properties: { a: { type: 'string' } },
    }) as Record<string, unknown>;
    expect(out.additionalProperties).toBe(false);
  });

  test('replaces an existing additionalProperties subschema with false (OpenAI strict-mode)', () => {
    const input = {
      type: 'object',
      properties: { key: { type: 'string' } },
      additionalProperties: { type: 'number' },
    };
    const out = normalizeJsonSchemaForOpenAiStrict(input) as Record<string, unknown>;
    // OpenAI strict-mode forbids open/typed additional properties; false is the
    // only accepted value, so the subschema is intentionally replaced.
    expect(out.additionalProperties).toBe(false);
    // Input is not mutated.
    expect(input.additionalProperties).toEqual({ type: 'number' });
  });

  test('leaves non-object schemas untouched', () => {
    const out = normalizeJsonSchemaForOpenAiStrict({ type: 'string' }) as Record<string, unknown>;
    expect(out.additionalProperties).toBeUndefined();
  });

  test('is idempotent — an already-normalized schema is structurally unchanged', () => {
    const alreadyNormalized = {
      type: 'object',
      properties: {
        a: { type: 'string' },
        nested: {
          type: 'object',
          properties: { b: { type: 'number' } },
          additionalProperties: false,
        },
      },
      additionalProperties: false,
    };
    const out = normalizeJsonSchemaForOpenAiStrict(alreadyNormalized);
    expect(out).toEqual(alreadyNormalized);
  });
});

describe('hasOpenAdditionalProperties', () => {
  test('ignores annotation data and property maps', () => {
    expect(
      hasOpenAdditionalProperties({
        properties: { additionalProperties: { const: true }, properties: {} },
        default: { properties: {}, additionalProperties: true },
      })
    ).toBe(false);
    expect(
      hasOpenAdditionalProperties({
        properties: { properties: { type: 'object', additionalProperties: true } },
      })
    ).toBe(true);
  });

  test('true when an object declares an open-record additionalProperties subschema', () => {
    expect(
      hasOpenAdditionalProperties({
        type: 'object',
        properties: { key: { type: 'string' } },
        additionalProperties: { type: 'number' },
      })
    ).toBe(true);
  });

  test('true when additionalProperties is the boolean true', () => {
    expect(hasOpenAdditionalProperties({ type: 'object', additionalProperties: true })).toBe(true);
  });

  test('detects an open-record subschema nested below a closed parent', () => {
    expect(
      hasOpenAdditionalProperties({
        type: 'object',
        additionalProperties: false,
        properties: {
          map: { type: 'object', additionalProperties: { type: 'string' } },
        },
      })
    ).toBe(true);
  });

  test('false when every object is already closed (additionalProperties:false)', () => {
    expect(
      hasOpenAdditionalProperties({
        type: 'object',
        properties: { a: { type: 'string' } },
        additionalProperties: false,
      })
    ).toBe(false);
  });

  test('false when no additionalProperties is declared anywhere', () => {
    expect(
      hasOpenAdditionalProperties({
        type: 'object',
        properties: { a: { type: 'string' } },
      })
    ).toBe(false);
  });

  test('does not flag a non-object node carrying additionalProperties (normalizer leaves it untouched)', () => {
    // No `type: object` and no `properties` → not an object node by the
    // normalizer's rule, so the normalizer would NOT rewrite it. The predicate
    // must match that and stay silent.
    expect(hasOpenAdditionalProperties({ additionalProperties: { type: 'string' } })).toBe(false);
  });
});
