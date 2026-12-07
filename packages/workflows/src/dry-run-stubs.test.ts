import { describe, expect, test } from 'bun:test';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { makeTestComposedWorkflow, makeTestWorkflow } from './test-utils';
import { loadDryRunStubs } from './dry-run';
import {
  dryRunWorkflow,
  useDryRunFiles,
  createDryRunStubScaffold,
  writeDryRunStubScaffold,
} from './dry-run-test-utils';

const { temporaryDirectory, temporaryFile } = useDryRunFiles();

describe('loadDryRunStubs', () => {
  test('loads scalar and structured node outputs', async () => {
    const result = await loadDryRunStubs(
      temporaryFile('classify: BUG\ndetails:\n  severity: high\n  count: 2\n')
    );

    expect(result).toEqual({ classify: 'BUG', details: { severity: 'high', count: 2 } });
  });

  test('rejects missing, list, and multi-document files', async () => {
    await expect(loadDryRunStubs('/definitely/missing/stubs.yaml')).rejects.toThrow(
      'Dry-run stub file not found'
    );
    await expect(loadDryRunStubs(temporaryFile('- one\n- two\n'))).rejects.toThrow(
      'expected one YAML mapping'
    );
    await expect(loadDryRunStubs(temporaryFile('one: value\n---\ntwo: value\n'))).rejects.toThrow(
      'expected one YAML mapping'
    );
  });

  test('rejects a fixture file with a targeted message instead of mis-reading it (#2772)', async () => {
    await expect(
      loadDryRunStubs(temporaryFile('fixture:\n  expect: completed\nnode-a: "stub"\n'))
    ).rejects.toThrow("this is a fixture file; run it with 'workflow test'");
    await expect(
      loadDryRunStubs(temporaryFile('exec-code: false\nnode-a: "stub"\n'))
    ).rejects.toThrow('workflow test');
  });
});

describe('dry-run stub scaffolding and sparse defaults (#2624)', () => {
  test.each([false, true])(
    'preserves authored null in agent and exec outputs with defaultStubs=%s',
    async defaultStubs => {
      const workflow = makeTestWorkflow({
        name: 'null-stubs',
        nodes: [
          { id: 'agent', prompt: 'Produce a value' },
          { id: 'exec', bash: 'echo unused' },
          {
            id: 'consumer',
            prompt: 'agent=$agent.output; exec=$exec.output',
            depends_on: ['agent', 'exec'],
          },
        ],
      });
      const stubs = await loadDryRunStubs(
        temporaryFile('agent: null\nexec: null\nconsumer: done\n')
      );
      const result = await dryRunWorkflow({ workflow, stubs, defaultStubs });

      expect(result.outcome).toBe('completed');
      expect(result.missingStubs).toEqual([]);
      expect(result.toleratedMissingStubs).toEqual([]);
      expect(result.unusedStubs).toEqual([]);
      for (const nodeId of ['agent', 'exec']) {
        expect(result.trace.find(entry => entry.nodeId === nodeId)).toMatchObject({
          state: 'stubbed',
          output: 'null',
        });
      }
      expect(result.trace.find(entry => entry.nodeId === 'consumer')?.resolvedText).toBe(
        'agent=null; exec=null'
      );
    }
  );

  test('writes YAML-native schema placeholders for flattened and loop-group node ids', async () => {
    const block = makeTestWorkflow({
      name: 'review-block',
      nodes: [
        {
          id: 'classify',
          prompt: 'classify',
          output_format: {
            type: 'object',
            properties: {
              kind: { type: 'string', enum: ['bug', 'feature'] },
              summary: { type: 'string', minLength: 5 },
              ready: { type: 'boolean' },
              score: { type: 'number', minimum: 2 },
              labels: { type: 'array', minItems: 1, items: { type: 'string' } },
              meta: {
                type: 'object',
                properties: { reviewed: { type: 'boolean' } },
                required: ['reviewed'],
              },
            },
            required: ['kind', 'summary', 'ready', 'score', 'labels', 'meta'],
          },
        },
        {
          id: 'group',
          loop_group: {
            until: 'TODO',
            max_iterations: 2,
            nodes: [
              { id: 'draft', prompt: 'draft' },
              { id: 'finish', prompt: 'finish', depends_on: ['draft'] },
            ],
          },
          depends_on: ['classify'],
        },
      ],
    });
    const parent = makeTestWorkflow({
      name: 'parent',
      nodes: [
        { id: 'review', include: 'review-block' },
        { id: 'approve', approval: { message: 'approve' }, depends_on: ['review'] },
        { id: 'stop', cancel: 'stop', depends_on: ['approve'] },
      ],
    });
    const workflow = makeTestComposedWorkflow([block, parent], 'parent');
    const directory = temporaryDirectory();
    const path = join(directory, 'fixtures', 'stubs.yaml');

    const written = await writeDryRunStubScaffold(workflow, path);
    const loaded = await loadDryRunStubs(path);

    expect(loaded).toEqual(written);
    expect(Object.keys(loaded).sort()).toEqual(['draft', 'finish', 'review__classify']);
    expect(loaded.review__classify).toEqual({
      kind: 'bug',
      summary: 'TTTTT',
      ready: false,
      score: 2,
      labels: ['TODO'],
      meta: { reviewed: false },
    });
    const yaml = await Bun.file(path).text();
    expect(
      yaml
        .split('\n')
        .slice(0, 2)
        .map(line => line.trimEnd())
    ).toEqual(['review__classify:', '  kind: bug']);
    expect(yaml).toContain('ready: false');
    await expect(writeDryRunStubScaffold(workflow, path)).rejects.toThrow(
      'stub scaffold already exists'
    );
  });

  for (const keyword of ['allOf', 'anyOf', 'oneOf']) {
    test.each(['composition-only', 'root-required', 'nested'])(
      `generates readable ${keyword} object stubs at %s`,
      async location => {
        const declaration = {
          type: 'object',
          properties: { action: { type: 'string', const: 'accept' } },
          required: ['action'],
        };
        const composed = { [keyword]: [declaration] };
        const outputFormat =
          location === 'nested'
            ? { type: 'object', properties: { proposal: composed }, required: ['proposal'] }
            : location === 'root-required'
              ? {
                  type: 'object',
                  required: ['action'],
                  [keyword]: [{ properties: declaration.properties }],
                }
              : composed;
        const field = location === 'nested' ? 'proposal.action' : 'action';
        const workflow = makeTestWorkflow({
          name: 'composed-stubs',
          nodes: [
            { id: 'producer', prompt: 'Propose', output_format: outputFormat },
            {
              id: 'consumer',
              prompt: `Action=$producer.output.${field}`,
              depends_on: ['producer'],
            },
          ],
        });
        const scaffold = createDryRunStubScaffold(workflow);
        expect(scaffold.producer).toEqual(
          location === 'nested' ? { proposal: { action: 'accept' } } : { action: 'accept' }
        );
        for (const options of [{ defaultStubs: true }, { stubs: scaffold }]) {
          const result = await dryRunWorkflow({ workflow, ...options });
          expect(result.outcome).toBe('completed');
          expect(result.trace[1]?.resolvedText).toBe('Action=accept');
        }
      }
    );
  }

  for (const keyword of ['allOf', 'anyOf', 'oneOf']) {
    test.each(['branch', 'direct'])(
      `preserves root reference context for nested ${keyword} %s candidates`,
      async candidate => {
        const workflow = makeTestWorkflow({
          name: 'root-reference-stubs',
          nodes: [
            {
              id: 'producer',
              prompt: 'Produce',
              output_format: {
                $id: 'https://example.com/root-reference-stubs',
                $defs: { action: { const: 'accept' }, text: { type: 'string' } },
                type: 'object',
                properties: {
                  proposal:
                    candidate === 'direct'
                      ? {
                          $id: '#proposal',
                          type: 'string',
                          minLength: 8,
                          [keyword]: [{ $ref: '#/$defs/text', minLength: 0 }],
                        }
                      : {
                          [keyword]: [
                            {
                              type: 'object',
                              properties: { action: { $ref: '#/$defs/action', const: 'accept' } },
                              required: ['action'],
                            },
                          ],
                        },
                },
                required: ['proposal'],
              },
            },
          ],
        });
        const scaffold = createDryRunStubScaffold(workflow);
        const expected = { proposal: candidate === 'direct' ? 'TTTTTTTT' : { action: 'accept' } };
        expect(scaffold.producer).toEqual(expected);
        for (const options of [{ stubs: scaffold }, { defaultStubs: true }]) {
          const result = await dryRunWorkflow({ workflow, ...options });
          expect(result.outcome).toBe('completed');
          expect(result.trace[0]?.output).toBe(JSON.stringify(expected));
        }
      }
    );
  }

  // Property-name escaping is keyword-independent (the composition keyword only picks
  // branches), so one keyword carries the name table.
  test.each(['a%b', 'a%2Fb', 'a%20b', 'a~/b%2F', 'plain', 'a/b', 'a~b', 'a b', 'a#b', 'å'])(
    'preserves literal property names in allOf scaffolds and defaults: %s',
    async property => {
      const workflow = makeTestWorkflow({
        name: 'literal-property-stubs',
        nodes: [
          {
            id: 'producer',
            prompt: 'Produce',
            output_format: {
              type: 'object',
              properties: {
                [property]: {
                  type: 'string',
                  minLength: 8,
                  allOf: [{ minLength: 0 }],
                },
              },
              required: [property],
            },
          },
        ],
      });
      const expected = { [property]: 'TTTTTTTT' };
      const scaffold = createDryRunStubScaffold(workflow);
      expect(scaffold.producer).toEqual(expected);
      for (const options of [{ stubs: scaffold }, { defaultStubs: true }]) {
        const result = await dryRunWorkflow({ workflow, ...options });
        expect(result.outcome).toBe('completed');
        expect(result.trace[0]?.output).toBe(JSON.stringify(expected));
      }
    }
  );

  for (const keyword of ['allOf', 'anyOf', 'oneOf']) {
    test(`preserves root reference context for ${keyword} array items`, async () => {
      const workflow = makeTestWorkflow({
        name: 'array-reference-stubs',
        nodes: [
          {
            id: 'producer',
            prompt: 'Produce',
            output_format: {
              $defs: { text: { type: 'string' } },
              type: 'array',
              minItems: 1,
              items: {
                type: 'string',
                minLength: 8,
                [keyword]: [{ $ref: '#/$defs/text', minLength: 0 }],
              },
            },
          },
        ],
      });
      const scaffold = createDryRunStubScaffold(workflow);
      expect(scaffold.producer).toEqual(['TTTTTTTT']);
      for (const options of [{ stubs: scaffold }, { defaultStubs: true }]) {
        const result = await dryRunWorkflow({ workflow, ...options });
        expect(result.outcome).toBe('completed');
        expect(result.trace[0]?.output).toBe('["TTTTTTTT"]');
      }
    });
  }

  const overlappingConstraints = [
    {
      field: 'minimum',
      root: { type: 'number', minimum: 10 },
      branch: { minimum: 0 },
      expected: 10,
    },
    {
      field: 'minLength',
      root: { type: 'string', minLength: 8 },
      branch: { minLength: 0 },
      expected: 'TTTTTTTT',
    },
    {
      field: 'minItems',
      root: { type: 'array', minItems: 2, items: { type: 'integer' } },
      branch: { minItems: 0 },
      expected: [0, 0],
    },
    {
      field: 'items',
      root: { type: 'array', minItems: 1, items: { const: 'keep' } },
      branch: { items: { type: 'string' } },
      expected: ['keep'],
    },
    {
      field: 'enum',
      root: { type: 'string', enum: ['keep'] },
      branch: { enum: ['other', 'keep'] },
      expected: 'keep',
    },
    {
      field: 'default',
      root: { type: 'string', enum: ['keep'], default: 'keep' },
      branch: { default: 'other' },
      expected: 'keep',
    },
    {
      field: 'type',
      root: { type: 'integer', minimum: 10 },
      branch: { type: ['integer'] },
      expected: 10,
    },
  ];

  for (const keyword of ['allOf', 'anyOf', 'oneOf']) {
    for (const location of ['root', 'nested']) {
      test.each(overlappingConstraints)(
        `preserves valid ${location} $field candidates with ${keyword} in scaffolds and defaults`,
        async ({ root, branch, expected }) => {
          const composed = { ...root, [keyword]: [branch] };
          const outputFormat =
            location === 'root'
              ? composed
              : { type: 'object', properties: { value: composed }, required: ['value'] };
          const value = location === 'root' ? expected : { value: expected };
          const workflow = makeTestWorkflow({
            name: 'overlapping-constraints',
            nodes: [{ id: 'producer', prompt: 'Produce', output_format: outputFormat }],
          });
          const scaffold = createDryRunStubScaffold(workflow);
          expect(scaffold.producer).toEqual(
            typeof value === 'string' ? JSON.stringify(value) : value
          );
          for (const options of [{ stubs: scaffold }, { defaultStubs: true }]) {
            const result = await dryRunWorkflow({ workflow, ...options });
            expect(result.outcome).toBe('completed');
            expect(result.trace[0]?.output).toBe(
              typeof value === 'string' ? value : JSON.stringify(value)
            );
          }
        }
      );
    }
  }

  test('combines required properties and overlapping nested allOf declarations', () => {
    const workflow = makeTestWorkflow({
      name: 'overlapping-stubs',
      nodes: [
        {
          id: 'producer',
          prompt: 'Propose',
          output_format: {
            type: 'object',
            required: ['proposal'],
            allOf: [
              {
                properties: {
                  proposal: {
                    type: 'object',
                    properties: { action: { type: 'string' } },
                    required: ['action'],
                  },
                },
              },
              {
                properties: {
                  proposal: {
                    properties: { action: { const: 'accept' }, reason: { type: 'string' } },
                    required: ['reason'],
                  },
                },
              },
            ],
          },
        },
      ],
    });
    expect(createDryRunStubScaffold(workflow)).toEqual({
      producer: { proposal: { action: 'accept', reason: 'TODO' } },
    });
  });

  test.each([
    ['nullable object (#6953)', { type: ['object', 'null'] }, {}],
    ['nullable string', { type: ['string', 'null'] }, 'TODO'],
    ['nullable integer', { type: ['integer', 'null'] }, 0],
    ['nullable number', { type: ['number', 'null'] }, 0],
    ['nullable boolean', { type: ['boolean', 'null'] }, false],
    ['nullable array', { type: ['array', 'null'] }, []],
    ['null listed first', { type: ['null', 'object'] }, {}],
    ['null only', { type: ['null'] }, null],
    ['enum before the type union', { type: ['object', 'null'], enum: [null] }, null],
    [
      'nullable object with required properties',
      {
        type: ['object', 'null'],
        properties: { verdict: { type: 'string' } },
        required: ['verdict'],
      },
      { verdict: 'TODO' },
    ],
    [
      'nullable object whose required property the object placeholder cannot satisfy',
      {
        type: ['object', 'null'],
        properties: { verdict: { type: 'string', maxLength: 3 } },
        required: ['verdict'],
      },
      null,
    ],
    [
      'union whose first member fails the schema',
      { type: ['object', 'string'], minProperties: 1 },
      'TODO',
    ],
    [
      'three-member union falling past a failing object',
      {
        type: ['object', 'string', 'null'],
        properties: { verdict: { type: 'string', maxLength: 3 } },
        required: ['verdict'],
      },
      'TODO',
    ],
    [
      'nullable values nested in an object',
      {
        type: 'object',
        properties: {
          inner: {
            type: ['object', 'null'],
            properties: { x: { type: ['integer', 'null'] } },
            required: ['x'],
          },
        },
        required: ['inner'],
      },
      { inner: { x: 0 } },
    ],
    [
      'nullable object as array items',
      { type: 'array', minItems: 1, items: { type: ['object', 'null'] } },
      [{}],
    ],
  ])('stubs a type union: %s', (_label, approved, expected) => {
    const workflow = makeTestWorkflow({
      name: 'nullable-stub',
      nodes: [
        {
          id: 'read',
          bash: 'echo unused',
          output_format: {
            type: 'object',
            properties: { approved },
            required: ['approved'],
          },
        },
      ],
    });
    expect(createDryRunStubScaffold(workflow)).toEqual({ read: { approved: expected } });
  });

  test('keeps the previous union stub when the enclosing schema rejects the preferred member', () => {
    // The property's own schema accepts {}, but the parent's if/then then requires
    // `verdict`, which only the full output_format check can see.
    const workflow = makeTestWorkflow({
      name: 'conditional-union',
      nodes: [
        {
          id: 'read',
          bash: 'echo unused',
          output_format: {
            type: 'object',
            properties: { approved: { type: ['object', 'string', 'null'] } },
            required: ['approved'],
            if: { properties: { approved: { type: 'object' } } },
            then: { properties: { approved: { required: ['verdict'] } } },
          },
        },
      ],
    });
    expect(createDryRunStubScaffold(workflow)).toEqual({ read: { approved: 'TODO' } });
  });

  test('rejects a type union when no member placeholder satisfies the schema', () => {
    const workflow = makeTestWorkflow({
      name: 'impossible-union',
      nodes: [
        {
          id: 'read',
          bash: 'echo unused',
          output_format: {
            type: ['object', 'integer'],
            minimum: 1,
            multipleOf: 7,
            properties: { code: { type: 'string', pattern: '^OK$' } },
            required: ['code'],
          },
        },
      ],
    });
    expect(() => createDryRunStubScaffold(workflow)).toThrow(
      "Cannot generate schema-valid dry-run stub for node 'read'"
    );
  });

  test('rejects a composed placeholder that fails the original schema', () => {
    const workflow = makeTestWorkflow({
      name: 'invalid-composed-placeholder',
      nodes: [
        {
          id: 'producer',
          prompt: 'Propose',
          output_format: {
            allOf: [
              {
                type: 'object',
                properties: { code: { type: 'string', pattern: '^OK$' } },
                required: ['code'],
              },
            ],
          },
        },
      ],
    });
    expect(() => createDryRunStubScaffold(workflow)).toThrow(
      'Cannot generate schema-valid dry-run stub'
    );
  });

  test('does not leave a partial file when a placeholder cannot satisfy the schema', async () => {
    const workflow = makeTestWorkflow({
      name: 'unsupported-placeholder',
      nodes: [
        {
          id: 'strict',
          prompt: 'strict',
          output_format: {
            type: 'object',
            properties: { code: { type: 'string', pattern: '^OK$' } },
            required: ['code'],
          },
        },
      ],
    });
    const directory = temporaryDirectory();
    const path = join(directory, 'stubs.yaml');

    await expect(writeDryRunStubScaffold(workflow, path)).rejects.toThrow(
      "Cannot generate schema-valid dry-run stub for node 'strict'"
    );
    expect(existsSync(path)).toBe(false);
  });

  test('owns prototype-named keys and coalesces compatible loop-body keys', async () => {
    const body = () => ({
      until: 'TODO',
      max_iterations: 1,
      nodes: [{ id: 'shared', prompt: 'work' }],
    });
    const workflow = makeTestWorkflow({
      name: 'shared-stub-keys',
      nodes: [
        { id: '__proto__', prompt: 'prototype' },
        { id: 'constructor', prompt: 'constructor' },
        { id: 'first', loop_group: body() },
        { id: 'second', loop_group: body() },
      ],
    });
    const directory = temporaryDirectory();
    const path = join(directory, 'stubs.yaml');

    const scaffold = await writeDryRunStubScaffold(workflow, path);
    const loaded = await loadDryRunStubs(path);
    const strict = await dryRunWorkflow({
      workflow,
      stubs: loaded,
    });
    const sparse = await dryRunWorkflow({
      workflow,
      defaultStubs: true,
    });

    expect(Object.keys(scaffold).sort()).toEqual(['__proto__', 'constructor', 'shared']);
    expect(scaffold.__proto__).toBe('TODO');
    expect(Object.getOwnPropertyDescriptor(scaffold, 'constructor')?.value).toBe('TODO');
    expect(Object.hasOwn(loaded, '__proto__')).toBe(true);
    expect(loaded.__proto__).toBe('TODO');
    expect(strict.outcome).toBe('completed');
    expect(strict.unusedStubs).toEqual([]);
    expect(sparse.outcome).toBe('completed');
    expect(sparse.trace.find(entry => entry.nodeId === '__proto__')?.output).toBe('TODO');
    expect(sparse.trace.filter(entry => entry.nodeId === 'shared')).toHaveLength(2);
  });

  test('selects a retained candidate after collecting every shared-key consumer', async () => {
    const body = (values: string[]) => ({
      until_bash: 'true',
      max_iterations: 1,
      nodes: [
        {
          id: 'shared',
          prompt: 'work',
          output_format: {
            type: 'object',
            properties: { kind: { type: 'string', enum: values } },
            required: ['kind'],
          },
        },
      ],
    });
    const workflow = makeTestWorkflow({
      name: 'retained-shared-candidate',
      nodes: [
        { id: 'first', loop_group: body(['A', 'B']) },
        { id: 'second', loop_group: body(['B', 'A', 'C']) },
        { id: 'third', loop_group: body(['C', 'B']) },
      ],
    });

    const scaffold = createDryRunStubScaffold(workflow);
    const result = await dryRunWorkflow({
      workflow,
      stubs: scaffold,
    });

    expect(scaffold.shared).toEqual({ kind: 'B' });
    expect(result.outcome).toBe('completed');
    expect(result.unusedStubs).toEqual([]);
  });

  test('rejects only genuinely incompatible nodes sharing one raw stub key', () => {
    const body = (only: string) => ({
      until: 'TODO',
      max_iterations: 1,
      nodes: [
        {
          id: 'shared',
          prompt: 'work',
          output_format: {
            type: 'object',
            properties: { kind: { type: 'string', enum: [only] } },
            required: ['kind'],
          },
        },
      ],
    });
    const workflow = makeTestWorkflow({
      name: 'incompatible-stub-keys',
      nodes: [
        { id: 'first', loop_group: body('first') },
        { id: 'second', loop_group: body('second') },
      ],
    });

    expect(() => createDryRunStubScaffold(workflow)).toThrow(
      "nodes sharing stub key 'shared' require incompatible values"
    );
  });

  test('fails closed on asynchronous output schemas without an unhandled rejection', async () => {
    const workflow = makeTestWorkflow({
      name: 'async-schema',
      nodes: [
        {
          id: 'strict',
          prompt: 'strict',
          output_format: {
            $async: true,
            type: 'object',
            properties: { code: { type: 'string' } },
            required: ['code'],
          },
        },
      ],
    });
    const directory = temporaryDirectory();
    const path = join(directory, 'stubs.yaml');

    await expect(writeDryRunStubScaffold(workflow, path)).rejects.toThrow(
      'asynchronous output_format schemas are unsupported'
    );
    const sparse = await dryRunWorkflow({
      workflow,
      defaultStubs: true,
    });

    expect(existsSync(path)).toBe(false);
    expect(sparse.outcome).toBe('failed');
    expect(sparse.trace[0]).toMatchObject({
      nodeId: 'strict',
      state: 'failed',
      reason: expect.stringContaining('asynchronous output_format schemas are unsupported'),
    });
  });

  test('holds an authored stub to the contract it stands in for', async () => {
    const workflow = makeTestWorkflow({
      name: 'stub-contract',
      nodes: [
        {
          id: 'certified',
          bash: 'echo hi',
          output_format: {
            type: 'object',
            properties: { pr_url: { type: 'string' } },
            required: ['pr_url'],
          },
        },
      ],
    });

    const missingField = await dryRunWorkflow({
      workflow,
      stubs: { certified: { url: 'https://example.test/pull/1' } },
    });
    expect(missingField.outcome).toBe('failed');
    expect(missingField.trace[0]).toMatchObject({
      nodeId: 'certified',
      state: 'failed',
      reason: expect.stringContaining('does not satisfy its output_format'),
    });

    const nullValue = await dryRunWorkflow({
      workflow,
      stubs: { certified: null },
    });
    expect(nullValue.outcome).toBe('failed');
    expect(nullValue.trace[0]).toMatchObject({
      nodeId: 'certified',
      state: 'failed',
      reason: expect.stringContaining('does not satisfy its output_format'),
    });

    const notJson = await dryRunWorkflow({
      workflow,
      stubs: { certified: 'https://example.test/pull/1' },
    });
    expect(notJson.outcome).toBe('failed');
    expect(notJson.trace[0]).toMatchObject({
      nodeId: 'certified',
      state: 'failed',
      reason: expect.stringContaining('is not one JSON document'),
    });

    const printed = await dryRunWorkflow({
      workflow,
      stubs: { certified: '{"pr_url":"https://example.test/pull/1"}' },
    });
    expect(printed.outcome).toBe('completed');
  });

  test('completes a 36-node composition with only three load-bearing overrides', async () => {
    const blockNodes = [
      {
        id: 'gate',
        prompt: 'gate',
        output_format: {
          type: 'object',
          properties: { verdict: { type: 'string', enum: ['go', 'stop'] } },
          required: ['verdict'],
        },
      },
      ...Array.from({ length: 11 }, (_, index) => ({
        id: `step-${String(index + 1)}`,
        prompt: `step ${String(index + 1)}`,
        depends_on: [index === 0 ? 'gate' : `step-${String(index)}`],
        ...(index === 0 ? { when: "$gate.output.verdict == 'go'" } : {}),
      })),
    ];
    const block = makeTestWorkflow({ name: 'large-block', nodes: blockNodes });
    const parent = makeTestWorkflow({
      name: 'large-parent',
      nodes: ['one', 'two', 'three'].map(id => ({ id, include: 'large-block' })),
    });
    const workflow = makeTestComposedWorkflow([block, parent], 'large-parent');
    expect(workflow.nodes).toHaveLength(36);
    const stubs = {
      one__gate: { verdict: 'go' },
      two__gate: { verdict: 'stop' },
      three__gate: { verdict: 'go' },
      never_reached: 'unused',
    };

    const sparse = await dryRunWorkflow({
      workflow,
      stubs,
      defaultStubs: true,
    });
    const strict = await dryRunWorkflow({
      workflow,
      stubs,
    });

    expect(sparse.outcome).toBe('completed');
    expect(sparse.missingStubs).toEqual([]);
    expect(sparse.unusedStubs).toEqual(['never_reached']);
    expect(sparse.trace.find(entry => entry.nodeId === 'one__step-1')?.state).toBe('stubbed');
    expect(sparse.trace.find(entry => entry.nodeId === 'two__step-1')?.state).toBe('skipped');
    expect(strict.outcome).toBe('failed');
    expect(strict.missingStubs).toEqual(['one__step-1', 'three__step-1']);
  });

  test('defaults loops to completion and still executes code under execCode', async () => {
    const workflow = makeTestWorkflow({
      name: 'default-loop-stubs',
      nodes: [
        { id: 'signal', loop: { prompt: 'work', until: 'DONE', max_iterations: 2 } },
        {
          id: 'field',
          loop: { prompt: 'work', until_field: 'done', max_iterations: 2 },
          output_format: {
            type: 'object',
            properties: { done: { type: 'boolean' } },
            required: ['done'],
          },
          depends_on: ['signal'],
        },
        { id: 'code', bash: 'printf live', depends_on: ['field'] },
      ],
    });

    const scaffold = createDryRunStubScaffold(workflow);
    const result = await dryRunWorkflow({
      workflow,
      defaultStubs: true,
      execCode: true,
    });

    expect(scaffold).toEqual({ signal: 'DONE', field: { done: true }, code: 'TODO' });
    expect(result.outcome).toBe('completed');
    expect(result.trace.find(entry => entry.nodeId === 'signal')?.reason).toContain(
      'completion signal'
    );
    expect(result.trace.find(entry => entry.nodeId === 'field')?.reason).toContain(
      "'done' is true"
    );
    expect(result.trace.find(entry => entry.nodeId === 'code')).toMatchObject({
      state: 'completed',
      reason: 'executed locally',
      output: 'live',
    });
  });

  test.each(['agent', 'exec', 'loop'] as const)(
    'hydrates canonical string output through authored and generated routes for %s',
    async kind => {
      const workflow = (trigger_rule?: 'all_done') =>
        makeTestWorkflow({
          name: 'string-output',
          nodes: [
            {
              id: 'result',
              ...(kind === 'loop'
                ? { loop: { prompt: 'Result', until: 'DONE', max_iterations: 1 } }
                : kind === 'exec'
                  ? { bash: 'echo unused' }
                  : { prompt: 'Result' }),
              ...(trigger_rule === undefined ? {} : { trigger_rule }),
              output_format: { type: 'string', enum: ['DONE'] },
            },
          ],
        });
      const scaffold = createDryRunStubScaffold(workflow());
      expect(scaffold).toEqual({ result: '"DONE"' });
      for (const options of [
        { workflow: workflow(), defaultStubs: true },
        { workflow: workflow('all_done') },
        { workflow: workflow(), stubs: scaffold },
        { workflow: workflow(), stubs: { result: '"DONE"' } },
      ]) {
        const result = await dryRunWorkflow(options);
        expect(result).toMatchObject({ outcome: 'completed', authoredOutcome: null });
        expect(result.trace[0]?.output).toBe('DONE');
        expect(result.summary).toBe('DONE');
        if (kind === 'loop') {
          expect(result.trace[0]?.reason).toContain('completion signal');
        }
      }
    }
  );

  test('generates array-typed output_format stubs', () => {
    const workflow = makeTestWorkflow({
      name: 'array-output',
      nodes: [
        {
          id: 'items',
          prompt: 'List items',
          output_format: {
            type: 'array',
            items: { type: 'string' },
            minItems: 2,
          },
        },
      ],
    });

    expect(createDryRunStubScaffold(workflow)).toEqual({ items: ['TODO', 'TODO'] });
  });

  test.each([
    ['boolean', { type: 'boolean' }, false],
    ['number', { type: 'number' }, 0],
    ['integer with minimum', { type: 'integer', minimum: 3 }, 3],
    ['null', { type: 'null' }, null],
    ['scalar const', { const: 5 }, 5],
  ])('generates %s-typed output_format stubs', (_name, outputFormat, expected) => {
    const workflow = makeTestWorkflow({
      name: 'scalar-output',
      nodes: [{ id: 'flag', prompt: 'Decide', output_format: outputFormat as never }],
    });

    expect(createDryRunStubScaffold(workflow)).toEqual({ flag: expected });
  });
});
