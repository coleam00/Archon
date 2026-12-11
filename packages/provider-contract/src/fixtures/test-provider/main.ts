import { PROVIDER_PLUGIN_PROTOCOL } from '../../plugin/wire';
import { z } from 'zod';
import { existsSync, writeFileSync } from 'node:fs';
import {
  serveProvider,
  providerPluginDescriptorSchema,
  type ProviderLogSink,
} from '@archon/provider-contract/plugin';

type TestProvider = ReturnType<Parameters<typeof serveProvider>[0]['create']>;

const modelFields = { model: z.string().min(1).optional() };
const configSchemas = {
  install: z.strictObject({ ...modelFields, env: z.record(z.string(), z.string()).optional() }),
  run: z.strictObject(modelFields),
  snapshot: z.object(modelFields),
};
export const descriptor = providerPluginDescriptorSchema.parse({
  protocol: PROVIDER_PLUGIN_PROTOCOL,
  id: 'test-provider',
  displayName: 'Test provider',
  version: '1',
  credentials: { kind: 'static', specs: [] },
  configSchema: {
    type: 'object',
    properties: { model: { type: 'string', minLength: 1 } },
    additionalProperties: false,
  },
  config: {
    install: z.toJSONSchema(configSchemas.install, { io: 'input' }),
    run: z.toJSONSchema(configSchemas.run, { io: 'input' }),
    snapshot: z.toJSONSchema(configSchemas.snapshot, { io: 'input' }),
    stripUnknownKeys: true,
  },
  capabilities: {
    backgroundWork: 'reported',
    sessionResume: true,
    mcp: false,
    hooks: false,
    skills: false,
    plugins: false,
    agents: false,
    toolRestrictions: false,
    structuredOutput: 'enforced',
    requiresAllPropertiesRequired: false,
    envInjection: true,
    costControl: false,
    costReporting: false,
    effortControl: false,
    fallbackModel: false,
    sandbox: false,
    settingSources: false,
    nativeTools: true,
    containerExec: true,
  },
});

export function createProvider(stateFile?: string, log?: ProviderLogSink): TestProvider {
  async function* parityQuery(
    options: Parameters<TestProvider['sendQuery']>[3]
  ): ReturnType<TestProvider['sendQuery']> {
    await log?.({ level: 'info', msg: 'provider.parity', bindings: { transport: 'ready' } });
    const tool = options?.nativeTools?.[0];
    if (!tool) throw new Error('missing host tool');
    yield {
      type: 'result',
      structuredOutput: {
        tool: await tool.handler({ action: 'inspect', enabled: true }),
        env: options?.env ?? {},
        hostPath: process.env.PATH ?? '',
      },
    };
    yield { type: 'settled' };
  }
  return {
    getType: () => descriptor.id,
    getCapabilities: () => descriptor.capabilities,
    diagnose: async ({ assistantConfig }) => ({
      checks: [
        {
          id: 'configuration',
          label: 'Configuration',
          status: assistantConfig?.model ? 'ok' : 'skip',
          message: 'Configuration inspected',
          remedy: 'Select a model',
        },
      ],
    }),
    // `TEST_PROVIDER_CATALOG` in the env picks a non-`models` answer. The user scope lists
    // one model per delivered credential, so a test sees what crossed the wire.
    listModels: async ({ scope, env, userCredentials, userCredentialEnvKeys }) => {
      const state = env.TEST_PROVIDER_CATALOG;
      if (state === 'not_connected' || state === 'unsupported') return { state };
      if (state === 'failed') return { state, reason: 'fixture lookup failed' };
      if (scope === 'install')
        return {
          state: 'models',
          models: [
            { id: 'fixture/model', label: 'Fixture model', reasoningLevels: ['low', 'high'] },
            { id: 'fixture/other', label: 'Other fixture model' },
          ],
        };
      return {
        state: 'models',
        models: [
          ...(userCredentials ?? []).map(credential => ({
            id: `${credential.vendor}/${credential.kind}`,
            label: credential.vendor,
          })),
          ...(userCredentialEnvKeys ?? []).flatMap(key =>
            env[key] ? [{ id: `env/${key}`, label: key }] : []
          ),
        ],
      };
    },
    checkCredential: async () => ({ state: 'usable', source: 'native' }),
    async *sendQuery(prompt, _cwd, resume, options): ReturnType<TestProvider['sendQuery']> {
      if (prompt === 'parity') {
        yield* parityQuery(options);
        return;
      }
      if (prompt === 'failure') {
        yield { type: 'result', isError: true, failure: { class: 'auth', evidence: 'HTTP 401' } };
        yield { type: 'settled' };
        return;
      }
      if (prompt === 'background' && stateFile) writeFileSync(stateFile, 'running');
      if (prompt === 'background')
        yield { type: 'subtask', taskId: 'test-task', status: 'started' };
      yield {
        type: 'result',
        text: prompt,
        sessionId: resume ?? 'test-session',
        tokens: { input: 3, output: 2, total: 5 },
        ...(options?.outputFormat ? { structuredOutput: { echo: prompt } } : {}),
      };
      if (prompt === 'background') {
        yield { type: 'subtask', taskId: 'test-task', status: 'running' };
        if (stateFile) {
          while (!existsSync(`${stateFile}.ack`)) await Bun.sleep(5);
          writeFileSync(stateFile, 'completed');
        }
        yield { type: 'subtask', taskId: 'test-task', status: 'completed' };
      }
      yield { type: 'settled' };
    },
  };
}

export const create = (): TestProvider => createProvider();
if (import.meta.main)
  await serveProvider({ descriptor, create: log => createProvider(process.argv[2], log) });
