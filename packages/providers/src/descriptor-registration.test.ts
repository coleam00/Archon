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

  test('a message never repeats the value that was refused', () => {
    const secret = 'sk-ant-not-a-real-key';
    expect(hostError(pi, { model: secret }, 'run').message).not.toContain(secret);
    expect(hostError(claude, { settingSources: [secret] }, 'install').message).not.toContain(
      secret
    );
  });

  test('a hand-written descriptor carries a message through a reference', () => {
    const schema = {
      type: 'object',
      properties: { model: { $ref: '#/$defs/model' } },
      $defs: { model: { type: 'string', minLength: 3, 'x-archon-error': 'expected a model id' } },
    };
    const handWritten = { ...claude, config: { install: schema, run: schema, snapshot: schema } };
    expect(hostError(handWritten, { model: 'x' }, 'run')).toEqual({
      fieldPath: 'model',
      message: 'expected a model id',
    });
  });
});
