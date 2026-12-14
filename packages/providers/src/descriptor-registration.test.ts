import { describe, expect, test } from 'bun:test';
import { InvalidProviderRunConfigError, type ProviderConfigScope } from '@archon/provider-contract';
import type { ProviderPluginDescriptor } from '@archon/provider-contract/plugin';
import type { z } from 'zod';
import { descriptor as claude } from './claude/descriptor';
import { configSchemas as claudeSchemas } from './claude/config';
import { descriptor as codex } from './codex/descriptor';
import { configSchemas as codexSchemas } from './codex/config';
import { descriptor as pi } from './community/pi/descriptor';
import { configSchemas as piSchemas } from './community/pi/config';
import { descriptorRegistration } from './descriptor-registration';
import { readRecordedRunDefaults } from './recorded-config';

function hostError(
  descriptor: ProviderPluginDescriptor,
  raw: Record<string, unknown>,
  scope: ProviderConfigScope
): { fieldPath: string; message: string } {
  // A JSON round trip leaves only what a descriptor carries over the plugin protocol.
  const { parseConfig } = descriptorRegistration(JSON.parse(JSON.stringify(descriptor)), () => {
    throw new Error('not started');
  });
  try {
    parseConfig(raw, scope);
  } catch (error) {
    if (!(error instanceof InvalidProviderRunConfigError)) throw error;
    return { fieldPath: error.fieldPath, message: error.message };
  }
  throw new Error('config was accepted');
}

function declaredMessage(
  schemas: Record<ProviderConfigScope, z.ZodType>,
  raw: Record<string, unknown>,
  scope: ProviderConfigScope
): string {
  const parsed = schemas[scope].safeParse(raw);
  if (parsed.success) throw new Error('the provider schema accepted the config');
  return parsed.error.issues[0].message;
}

describe('the host reports the message a provider schema declares', () => {
  test.each([
    ['a Pi model without a vendor prefix', pi, piSchemas, { model: 'minimax-m3' }, 'run', 'model'],
    ['a blank Claude model', claude, claudeSchemas, { model: '  ' }, 'run', 'model'],
    [
      'an unknown Claude setting source',
      claude,
      claudeSchemas,
      { settingSources: ['projekt'] },
      'install',
      'settingSources.0',
    ],
    [
      'an unknown Codex effort',
      codex,
      codexSchemas,
      { modelReasoningEffort: 'extreme' },
      'install',
      'modelReasoningEffort',
    ],
    ['Pi env in a run', pi, piSchemas, { env: { A: 'b' } }, 'run', 'env'],
  ] as const)('%s', (_label, descriptor, schemas, raw, scope, fieldPath) => {
    expect(hostError(descriptor, raw, scope)).toEqual({
      fieldPath,
      message: declaredMessage(schemas, raw, scope),
    });
  });

  test('a refused value is not repeated, with or without a declared message', () => {
    const secret = 'sk-ant-not-a-real-key';
    for (const [descriptor, raw, fieldPath] of [
      [pi, { model: secret }, 'model'],
      [claude, { settingSources: [secret] }, 'settingSources.0'],
      [codex, { webSearchMode: secret }, 'webSearchMode'],
    ] as const) {
      const error = hostError(descriptor, raw, 'install');
      expect(error.fieldPath).toBe(fieldPath);
      expect(error.message).not.toContain(secret);
    }
  });
});

describe('a recorded run reads its defaults by the run rules, dropping undeclared keys', () => {
  const registration = (descriptor: ProviderPluginDescriptor) =>
    descriptorRegistration(JSON.parse(JSON.stringify(descriptor)), () => {
      throw new Error('not started');
    });

  test('an undeclared key is dropped at the root and in nested objects, and refused for a run', () => {
    const claudeConfig = readRecordedRunDefaults(registration(claude), {
      model: 'sonnet',
      extra: 1,
    });
    expect(claudeConfig).toEqual({ model: 'sonnet' });
    const piConfig = readRecordedRunDefaults(registration(pi), {
      model: 'openai/gpt',
      nodes: { x: { interactive: false, extra: 1 } },
    });
    expect(piConfig).toEqual({ model: 'openai/gpt', nodes: { x: { interactive: false } } });
    expect(hostError(claude, { model: 'sonnet', extra: 1 }, 'run').fieldPath).toBe('extra');
  });

  test('a declared value is still refused with its declared message', () => {
    const read = () => readRecordedRunDefaults(registration(claude), { model: '  ', extra: 1 });
    expect(read).toThrow(InvalidProviderRunConfigError);
    expect(read).toThrow(declaredMessage(claudeSchemas, { model: '  ' }, 'run'));
  });

  // A hand-written run schema: a normalized model, a closed nested object, an open nested
  // object (named fields, additionalProperties omitted), and a choice between strict objects.
  const strictObject = (key: string) => ({
    type: 'object',
    properties: { [key]: { type: 'string' } },
    required: [key],
    additionalProperties: false,
  });
  const run = {
    type: 'object',
    properties: {
      model: { type: 'string', minLength: 3, 'x-archon-normalize': 'trim' },
      limits: {
        type: 'object',
        properties: { tokens: { type: 'number' } },
        additionalProperties: false,
      },
      settings: { type: 'object', properties: { flag: { type: 'boolean' } } },
      mode: { anyOf: [strictObject('fast'), strictObject('slow')] },
    },
    additionalProperties: false,
  };
  const handWritten = registration({
    ...claude,
    config: { install: run, run, snapshot: run },
  });

  test('a key a closed object does not declare is dropped at every depth', () => {
    expect(
      readRecordedRunDefaults(handWritten, {
        model: 'abc',
        limits: { tokens: 1, newer: 1 },
        mode: { slow: 'yes' },
        newer: 1,
      })
    ).toEqual({ model: 'abc', limits: { tokens: 1 }, mode: { slow: 'yes' } });
  });

  test('an open object reads back as written, keeping keys it does not name', () => {
    const written = handWritten.parseConfig(
      { model: 'abc', settings: { flag: true, custom: 'keep' } },
      'snapshot'
    );
    expect(written).toEqual({ model: 'abc', settings: { flag: true, custom: 'keep' } });
    const recorded = readRecordedRunDefaults(handWritten, JSON.parse(JSON.stringify(written)));
    expect(recorded).toEqual(written);
    expect(handWritten.parseConfig(recorded, 'run')).toEqual(written);
  });

  // The run validator alone decides which keys are unknown: these closed objects still
  // accept a key through another rule, so a clean record keeps it.
  test.each([
    ['patternProperties', { patternProperties: { '^ext_': { type: 'string' } } }, 'ext_custom'],
    ['propertyNames', { propertyNames: { type: 'string' } }, 'custom'],
  ])('a closed object with %s reads back as written', (_label, rule, key) => {
    const settings = {
      type: 'object',
      properties: { flag: { type: 'boolean' } },
      additionalProperties: false,
      ...rule,
    };
    const run = { type: 'object', properties: { settings }, additionalProperties: false };
    const provider = registration({ ...claude, config: { install: run, run, snapshot: run } });
    const record = { settings: { flag: true, [key]: 'keep' } };
    const written = JSON.parse(JSON.stringify(provider.parseConfig(record, 'snapshot')));
    const recorded = readRecordedRunDefaults(provider, written);
    expect(recorded).toEqual(written);
    expect(provider.parseConfig(recorded, 'run')).toEqual(provider.parseConfig(record, 'run'));
  });

  test('a clean recorded default of a built-in provider reads back unchanged', () => {
    for (const [descriptor, record] of [
      [claude, { model: 'sonnet', settingSources: ['user'] }],
      [codex, { model: 'gpt-5', modelReasoningEffort: 'high' }],
      [
        pi,
        { model: 'openai/gpt', enableExtensions: false, nodes: { plan: { interactive: false } } },
      ],
    ] as const) {
      const provider = registration(descriptor);
      const written = JSON.parse(JSON.stringify(provider.parseConfig(record, 'snapshot')));
      expect(readRecordedRunDefaults(provider, written)).toEqual(written);
    }
  });

  test('a recorded value is returned as recorded, so a run parse reads it as before', () => {
    const recorded = readRecordedRunDefaults(handWritten, { model: ' x ' });
    expect(recorded).toEqual({ model: ' x ' });
    expect(handWritten.parseConfig(recorded, 'run')).toEqual({ model: 'x' });
  });

  // Composed shapes, where which keys are declared depends on which rule applies.
  const strictMode = (key: string, required: boolean) => ({
    type: 'object',
    properties: { [key]: { type: 'string' } },
    ...(required ? { required: [key] } : {}),
    additionalProperties: false,
  });
  const withMode = (mode: ProviderPluginDescriptor['configSchema']) => ({
    type: 'object',
    properties: { mode },
    additionalProperties: false,
  });
  const choice = (keyword: 'anyOf' | 'oneOf', slowRequired: boolean) =>
    withMode({ [keyword]: [strictMode('fast', false), strictMode('slow', slowRequired)] });
  const payloadChoice = (keyword: 'anyOf' | 'oneOf') =>
    withMode({
      [keyword]: [
        {
          type: 'object',
          properties: {
            kind: { const: 'fast' },
            payload: {
              type: 'object',
              properties: { a: { type: 'string' } },
              additionalProperties: false,
            },
          },
          required: ['kind'],
          additionalProperties: false,
        },
        {
          type: 'object',
          properties: { kind: { const: 'slow' }, payload: { type: 'object' } },
          required: ['kind'],
          additionalProperties: false,
        },
      ],
    });
  const slowPayload = { kind: 'slow', payload: { custom: 'keep' } };
  const outcome = (read: () => unknown) => {
    try {
      return read();
    } catch (error) {
      if (!(error instanceof InvalidProviderRunConfigError)) throw error;
      return 'refused';
    }
  };
  test.each([
    ['anyOf, later strict branch requiring the key', choice('anyOf', true), { slow: 'yes' }],
    ['oneOf, later strict branch requiring the key', choice('oneOf', true), { slow: 'yes' }],
    ['anyOf, later strict branch with it optional', choice('anyOf', false), { slow: 'yes' }],
    ['oneOf, later strict branch with it optional', choice('oneOf', false), { slow: 'yes' }],
    ['anyOf, open payload beside a strict one', payloadChoice('anyOf'), slowPayload],
    ['oneOf, open payload beside a strict one', payloadChoice('oneOf'), slowPayload],
    [
      'allOf, a member that adds a required key',
      withMode({
        allOf: [
          { type: 'object', properties: { fast: { type: 'string' } }, required: ['fast'] },
          { type: 'object', properties: { slow: { type: 'string' } }, required: ['slow'] },
        ],
      }),
      { fast: 'a', slow: 'b' },
    ],
  ])('a recorded %s reads as the run rules read it', (_label, run, mode) => {
    const provider = registration({ ...claude, config: { install: run, run, snapshot: run } });
    const written = provider.parseConfig({ mode }, 'snapshot');
    expect(written).toEqual({ mode });
    const stored = JSON.parse(JSON.stringify(written));
    // Clean, and with a newer key in the plain object around the composition: as written.
    expect(readRecordedRunDefaults(provider, stored)).toEqual(written);
    expect(readRecordedRunDefaults(provider, { ...stored, newer: 1 })).toEqual(written);
    // A newer key inside the composition is not judged here: the run rules accept or refuse it.
    const inside = { mode: { ...stored.mode, newer: 1 } };
    expect(outcome(() => readRecordedRunDefaults(provider, inside))).toEqual(
      outcome(() => provider.parseConfig(inside, 'run'))
    );
  });
});

describe('a hand-written descriptor', () => {
  const declared = 'declared message';
  const annotated = { type: 'string', minLength: 3, 'x-archon-error': declared };
  const plain = { type: 'string', minLength: 3 };
  const errorFor = (schema: ProviderPluginDescriptor['configSchema'], raw = { model: 'x' }) =>
    hostError(
      { ...claude, config: { install: schema, run: schema, snapshot: schema } },
      raw,
      'run'
    );

  test.each([
    ['a pattern property', { patternProperties: { '^mod': annotated } }],
    [
      'a reference target',
      { properties: { model: { $ref: '#/$defs/m' } }, $defs: { m: annotated } },
    ],
    [
      'an annotation beside a reference',
      {
        properties: { model: { $ref: '#/$defs/m', 'x-archon-error': declared } },
        $defs: { m: plain },
      },
    ],
    [
      'an annotation on a composed field',
      { properties: { model: { anyOf: [plain, { type: 'null' }], 'x-archon-error': declared } } },
    ],
  ])('reports the message of %s', (_label, schema) => {
    expect(errorFor({ type: 'object', ...schema })).toEqual({
      fieldPath: 'model',
      message: declared,
    });
  });

  test.each([
    [
      'another conjunct refused the value',
      {
        properties: { model: { allOf: [{ type: 'string', 'x-archon-error': declared }, plain] } },
      },
    ],
    [
      'an overlapping pattern refused the value',
      {
        properties: { model: { type: 'string', 'x-archon-error': declared } },
        patternProperties: { '^mod': plain },
      },
    ],
    [
      'the record value rule beside propertyNames refused the value',
      {
        propertyNames: { type: 'string' },
        properties: { model: { type: 'string', 'x-archon-error': declared } },
        additionalProperties: plain,
      },
    ],
    [
      'the message belongs to undeclared keys',
      { properties: { model: plain }, additionalProperties: annotated },
    ],
    [
      'the message belongs to one union branch',
      { properties: { model: { anyOf: [annotated, { type: 'number' }] } } },
    ],
  ])('keeps the generic message when %s', (_label, schema) => {
    const error = errorFor({ type: 'object', ...schema });
    expect(error.fieldPath).toBe('model');
    expect(error.message).not.toBe(declared);
  });

  test('keeps the generic message when the key was refused, not its value', () => {
    const error = errorFor(
      {
        type: 'object',
        propertyNames: { type: 'string', maxLength: 2 },
        additionalProperties: annotated,
      },
      { model: 'long enough' }
    );
    expect(error.fieldPath).toBe('model');
    expect(error.message).not.toBe(declared);
  });
});
