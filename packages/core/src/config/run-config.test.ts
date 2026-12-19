// @archon-test-isolated
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'bun:test';
import {
  registerBuiltinProviders,
  registerCommunityProviders,
  registerProvider,
} from '@archon/providers/in-process';
import { getRegistration, providerRegistry } from '@archon/providers';
import { readRecordedRunDefaults } from '@archon/providers/recorded-config';
import { prepareRunAiConfiguration } from '@archon/workflows/run-preflight';
import type { WorkflowRun } from '@archon/workflows/schemas/workflow-run';
import { makeTestResolvedWorkflow } from '@archon/workflows/test-utils';
import { removeTempTree } from '@archon/paths/test-utils';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  loadWorkflowRunConfigFile,
  parseWorkflowRunConfig,
  sealWorkflowRunConfig,
  unsealWorkflowRunConfig,
  workflowRunConfigFromRun,
  workflowRunConfigKeys,
} from './run-config';
import { workflowRunConfigLayerSchema } from '@archon/workflows/schemas/run-config';
import { decryptToken, encryptToken, getEncryptionKey } from '../utils/token-crypto';

const TEST_KEY = 'ab'.repeat(32);
let previousKey: string | undefined;

beforeAll(() => {
  registerBuiltinProviders();
  registerCommunityProviders();
  // A provider with no reasoning control, as a community plugin may declare.
  const claude = getRegistration('claude');
  registerProvider({
    ...claude,
    id: 'no-effort',
    capabilities: { ...claude.capabilities, effortControl: false },
  });
});

beforeEach(() => {
  previousKey = process.env.TOKEN_ENCRYPTION_KEY;
  process.env.TOKEN_ENCRYPTION_KEY = TEST_KEY;
});

afterEach(() => {
  if (previousKey === undefined) delete process.env.TOKEN_ENCRYPTION_KEY;
  else process.env.TOKEN_ENCRYPTION_KEY = previousKey;
});

describe('workflow run config', () => {
  it('normalizes the complete runtime-owned sparse surface', () => {
    const parsed = parseWorkflowRunConfig(
      {
        defaultAssistant: 'pi',
        assistants: { pi: { model: 'minimax/MiniMax-M3', enableExtensions: false } },
        tiers: { large: { provider: 'codex', model: 'gpt-5.6-sol' } },
        aliases: { '@planner': { provider: 'claude', model: 'opus' } },
        workflows: { toolCallAttentionMs: 60000 },
        docs: { path: 'handbook' },
        env: { BENCH_TOKEN: 'top-secret' },
      },
      { kind: 'http', label: 'inline' }
    );

    expect(parsed).toEqual({
      source: { kind: 'http', label: 'inline' },
      layer: {
        assistant: 'pi',
        assistants: { pi: { model: 'minimax/MiniMax-M3', enableExtensions: false } },
        tiers: { large: { provider: 'codex', model: 'gpt-5.6-sol' } },
        aliases: { '@planner': { provider: 'claude', model: 'opus' } },
        workflows: { toolCallAttentionMs: 60000 },
        docsPath: 'handbook',
        envVars: { BENCH_TOKEN: 'top-secret' },
      },
    });
  });

  it('projects every accepted runtime key to its layer field and sealed key paths', () => {
    const projections = {
      assistant: { value: 'pi', layer: { assistant: 'pi' }, paths: ['assistant'] },
      defaultAssistant: { value: 'pi', layer: { assistant: 'pi' }, paths: ['assistant'] },
      assistants: {
        value: { pi: { enableExtensions: false, extensionFlags: { auth: 'secret' } }, codex: {} },
        layer: {
          assistants: {
            pi: { enableExtensions: false, extensionFlags: { auth: 'secret' } },
            codex: {},
          },
        },
        paths: [
          'assistants.codex',
          'assistants.pi.enableExtensions',
          'assistants.pi.extensionFlags',
        ],
      },
      aliases: {
        value: { '@planner': { provider: 'claude', model: 'opus' } },
        layer: { aliases: { '@planner': { provider: 'claude', model: 'opus' } } },
        paths: ['aliases.@planner'],
      },
      tiers: {
        value: { large: { provider: 'codex', model: 'gpt-5.6-sol' } },
        layer: { tiers: { large: { provider: 'codex', model: 'gpt-5.6-sol' } } },
        paths: ['tiers.large'],
      },
      workflows: {
        value: { toolCallAttentionMs: 60000 },
        layer: { workflows: { toolCallAttentionMs: 60000 } },
        paths: ['workflows.toolCallAttentionMs'],
      },
      docs: { value: { path: 'handbook' }, layer: { docsPath: 'handbook' }, paths: ['docs.path'] },
      env: {
        value: { BENCH_TOKEN: 'test-value' },
        layer: { envVars: { BENCH_TOKEN: 'test-value' } },
        paths: ['env.BENCH_TOKEN'],
      },
    };
    expect(Object.keys(projections).sort()).toEqual([...workflowRunConfigKeys].sort());
    const entries = Object.values(projections);
    expect([...new Set(entries.flatMap(entry => Object.keys(entry.layer)))].sort()).toEqual(
      [...workflowRunConfigLayerSchema.keyof().options].sort()
    );
    for (const [key, { value, layer, paths }] of Object.entries(projections)) {
      const parsed = parseWorkflowRunConfig({ [key]: value }, { kind: 'http', label: key });
      expect(parsed.layer).toEqual(layer);
      expect(sealWorkflowRunConfig(parsed.layer, parsed.source).keys).toEqual(paths);
    }
    const combined = workflowRunConfigLayerSchema.parse(
      Object.assign({}, ...entries.map(entry => entry.layer))
    );
    expect(sealWorkflowRunConfig(combined, { kind: 'http', label: 'inline' }).keys).toEqual(
      [...new Set(entries.flatMap(entry => entry.paths))].sort()
    );
  });

  it('rejects unknown, ambiguous, and every unavailable top-level key with its name', () => {
    expect(() => parseWorkflowRunConfig(null, { kind: 'http', label: 'inline' })).toThrow(
      "Invalid run config at 'document'"
    );
    expect(() =>
      parseWorkflowRunConfig({ mystery: true }, { kind: 'http', label: 'inline' })
    ).toThrow("Unknown run config key 'mystery'");
    expect(() =>
      parseWorkflowRunConfig(
        { assistant: 'pi', defaultAssistant: 'claude' },
        { kind: 'http', label: 'inline' }
      )
    ).toThrow("both 'assistant' and 'defaultAssistant'");
    expect(() =>
      parseWorkflowRunConfig(
        { workflows: { autoResumeOnQuotaReset: true, mystery: true } },
        { kind: 'http', label: 'inline' }
      )
    ).toThrow("Invalid run config at 'workflows'");
    expect(() =>
      parseWorkflowRunConfig(
        { workflows: { quotaDeadlineMs: 60_000 } },
        { kind: 'http', label: 'inline' }
      )
    ).toThrow(
      "Invalid run config at 'workflows': workflows.quotaDeadlineMs has been removed. A run that hits a provider usage limit waits until the reset time the provider reports"
    );

    // Install and repository config only: a sealed run layer is read by older binaries,
    // whose strict schema refuses keys they do not know.
    expect(() =>
      parseWorkflowRunConfig(
        { workflows: { stallMessageLimit: 0 } },
        { kind: 'http', label: 'inline' }
      )
    ).toThrow("Invalid run config at 'workflows'");

    for (const key of [
      'commands',
      'defaults',
      'worktree',
      'container',
      'botName',
      'streaming',
      'concurrency',
      'recommendedWorkflows',
    ]) {
      expect(() =>
        parseWorkflowRunConfig({ [key]: {} }, { kind: 'http', label: 'inline' })
      ).toThrow(`Run config key '${key}' cannot apply`);
    }
  });

  it('rejects model settings that cannot execute or survive resume', () => {
    expect(() =>
      parseWorkflowRunConfig({ assistant: 'not-registered' }, { kind: 'http', label: 'inline' })
    ).toThrow("Invalid run config at 'assistant': Unknown provider: 'not-registered'");
    for (const [name, error] of [
      ['planner', "Alias name 'planner' must be '@' followed by a name (e.g. '@planner')."],
      ['@', "Alias name '@' must be '@' followed by a name (e.g. '@fast')."],
    ]) {
      expect(() =>
        parseWorkflowRunConfig(
          { aliases: { [name]: { provider: 'claude', model: 'opus' } } },
          { kind: 'http', label: 'inline' }
        )
      ).toThrow(`Invalid run config at 'aliases.${name}': ${error}`);
    }
    expect(() =>
      parseWorkflowRunConfig(
        {
          tiers: {
            large: { provider: 'codex', model: 'gpt-5.6-sol', effort: 'banana' },
          },
        },
        { kind: 'http', label: 'inline' }
      )
    ).toThrow("Invalid run config at 'tiers.large.effort'");
    expect(() =>
      parseWorkflowRunConfig(
        {
          tiers: {
            large: { provider: 'codex', model: 'gpt-5.6-sol', typo: true },
          },
        },
        { kind: 'http', label: 'inline' }
      )
    ).toThrow("Invalid run config at 'tiers.large'");
    expect(() =>
      parseWorkflowRunConfig(
        { aliases: { '@bad': { provider: 'pi', model: 'banana' } } },
        { kind: 'http', label: 'inline' }
      )
    ).toThrow("Invalid run config at 'aliases.@bad.model'");
    for (const value of ['', '   ']) {
      expect(() =>
        parseWorkflowRunConfig(
          { tiers: { large: { provider: 'claude', model: value } } },
          { kind: 'http', label: 'inline' }
        )
      ).toThrow("Invalid run config at 'tiers.large.model'");
      expect(() =>
        parseWorkflowRunConfig(
          { assistants: { codex: { model: value } } },
          { kind: 'http', label: 'inline' }
        )
      ).toThrow("Invalid run config at 'assistants.codex.model'");
    }
    expect(() =>
      parseWorkflowRunConfig(
        {
          aliases: {
            '@unsupported': { provider: 'no-effort', model: 'some-model', effort: 'high' },
          },
        },
        { kind: 'http', label: 'inline' }
      )
    ).toThrow("Invalid run config at 'aliases.@unsupported.effort'");
    expect(() =>
      parseWorkflowRunConfig(
        {
          tiers: {
            medium: { provider: 'codex', model: 'gpt-5.6', thinking: 'adaptive' },
          },
        },
        { kind: 'http', label: 'inline' }
      )
    ).toThrow(/tiers\.medium\.thinking.*effort:/);
  });

  it('rejects Pi defaults whose consumers own process-lifetime state', () => {
    for (const [key, value] of [
      ['env', { TOKEN: 'secret' }],
      ['maxConcurrent', 1],
    ] as const) {
      expect(() =>
        parseWorkflowRunConfig(
          { assistants: { pi: { [key]: value } } },
          { kind: 'http', label: 'inline' }
        )
      ).toThrow(`Invalid run config at 'assistants.pi.${key}': Pi `);
    }
  });

  it('rejects provider defaults that execution would silently discard', () => {
    for (const [provider, defaults, path] of [
      ['codex', { modelReasoningEffort: 'banana' }, 'assistants.codex.modelReasoningEffort'],
      ['codex', { webSearchMode: 'realtime' }, 'assistants.codex.webSearchMode'],
      ['codex', { typo: true }, 'assistants.codex.typo'],
      ['claude', { settingSources: 'project' }, 'assistants.claude.settingSources'],
      ['claude', { claudeBinaryPath: '   ' }, 'assistants.claude.claudeBinaryPath'],
      ['codex', { codexBinaryPath: '' }, 'assistants.codex.codexBinaryPath'],
      ['pi', { apiKey: 'secret' }, 'assistants.pi.apiKey'],
      ['pi', { model: 'banana' }, 'assistants.pi.model'],
    ] as const) {
      expect(() =>
        parseWorkflowRunConfig(
          { assistants: { [provider]: defaults } },
          { kind: 'http', label: 'inline' }
        )
      ).toThrow(`Invalid run config at '${path}'`);
    }
  });

  it('rejects retired thinking presets for every provider and names effort', () => {
    for (const provider of ['pi', 'codex']) {
      expect(() =>
        parseWorkflowRunConfig(
          {
            tiers: {
              large: { provider, model: 'openai/gpt-5.6', thinking: 'enabled' },
            },
          },
          { kind: 'http', label: 'inline' }
        )
      ).toThrow(/tiers\.large\.thinking.*effort:/);
    }
  });

  it('persists the provider-normalized value consumed by execution', () => {
    const parsed = parseWorkflowRunConfig(
      { assistants: { codex: { modelReasoningEffort: 'max' } } },
      { kind: 'http', label: 'inline' }
    );

    expect(parsed.layer.assistants?.codex).toEqual({ modelReasoningEffort: 'max' });
    expect(
      parseWorkflowRunConfig(
        {
          assistants: { pi: { model: ' openai / gpt-5.6 ' } },
          tiers: { large: { provider: 'pi', model: ' openai / gpt-5.6 ' } },
        },
        { kind: 'http', label: 'inline' }
      ).layer
    ).toMatchObject({
      assistants: { pi: { model: 'openai/gpt-5.6' } },
      tiers: { large: { provider: 'pi', model: 'openai/gpt-5.6' } },
    });
  });

  it('seals secrets for replay while exposing only attribution and key paths', () => {
    const input = parseWorkflowRunConfig(
      {
        assistants: { pi: { extensionFlags: { auth: 'provider-secret' } } },
        env: { TOKEN: 'env-secret' },
      },
      { kind: 'cli', label: 'config.minimax.yaml' }
    );
    const metadata = sealWorkflowRunConfig(input.layer, input.source);
    const serialized = JSON.stringify(metadata);

    expect(serialized).not.toContain('provider-secret');
    expect(serialized).not.toContain('env-secret');
    expect(metadata.keys).toEqual(['assistants.pi.extensionFlags', 'env.TOKEN']);
    expect(unsealWorkflowRunConfig(metadata)).toEqual(input.layer);
  });

  it('reads the run config another run started with, naming that run as the source', () => {
    const run_config = sealWorkflowRunConfig(
      { assistant: 'codex' },
      { kind: 'cli', label: 'config.claude.yaml' }
    );
    expect(workflowRunConfigFromRun({ id: 'r1', metadata: { run_config } })).toEqual({
      layer: { assistant: 'codex' },
      source: { kind: 'cli', label: 'run r1 (config.claude.yaml)' },
    });
    // A run started without --config ran on the install's config alone.
    expect(workflowRunConfigFromRun({ id: 'r2', metadata: {} })).toBeUndefined();
  });

  it('reads a sealed record a newer binary extended, ignoring keys this binary does not know', () => {
    const layer = {
      docsPath: 'handbook',
      workflows: { toolCallAttentionMs: 60000 },
    };
    const clean = sealWorkflowRunConfig(layer, { kind: 'cli', label: 'config.yaml' });
    const newer = {
      ...clean,
      laterEnvelope: { added: true },
      source: { ...clean.source, laterSource: 'added' },
      ciphertext: encryptToken(
        JSON.stringify({
          ...layer,
          laterLayerKey: { added: true },
          workflows: { ...layer.workflows, laterPolicy: true },
        }),
        getEncryptionKey()
      ),
    };
    expect(unsealWorkflowRunConfig(newer)).toEqual(layer);
    expect(workflowRunConfigFromRun({ id: 'r1', metadata: { run_config: newer } })).toEqual({
      layer,
      source: { kind: 'cli', label: 'run r1 (config.yaml)' },
    });
    // Sealing a restored layer writes only the keys this binary declares.
    const resealed = sealWorkflowRunConfig(unsealWorkflowRunConfig(newer), clean.source);
    expect(JSON.parse(decryptToken(resealed.ciphertext, getEncryptionKey()))).toEqual(layer);
  });

  it('resumes a run whose sealed config and envelope carry keys a newer binary added', async () => {
    const layer = {
      docsPath: 'handbook',
      envVars: { BENCH_TOKEN: 'top-secret' },
      workflows: { toolCallAttentionMs: 60000 },
    };
    const clean = sealWorkflowRunConfig(layer, { kind: 'cli', label: 'config.yaml' });
    const newer = {
      ...clean,
      laterEnvelope: { added: true },
      source: { ...clean.source, laterSource: 'added' },
      ciphertext: encryptToken(
        JSON.stringify({
          ...layer,
          laterLayerKey: { added: true },
          workflows: { ...layer.workflows, laterPolicy: true },
        }),
        getEncryptionKey()
      ),
    };
    const savedRun = (metadata: Record<string, unknown>): WorkflowRun => ({
      origin: {},
      id: 'resume-run',
      workflow_name: 'resume-check',
      conversation_id: 'conversation-1',
      parent_conversation_id: null,
      codebase_id: null,
      status: 'running',
      outcome: null,
      completed_outcome: null,
      user_message: '',
      metadata,
      active_phase_started_at: null,
      started_at: new Date(),
      completed_at: null,
      last_activity_at: null,
      working_path: null,
      user_id: null,
      parent_run_id: null,
      adopted_from_run_id: null,
      output_root: null,
      checkout_baseline: null,
      files_retired_at: null,
      item_id: null,
    });
    const workflow = makeTestResolvedWorkflow({
      name: 'resume-check',
      nodes: [{ id: 'work', bash: 'true' }],
    });
    const deps = {
      providers: providerRegistry,
      loadConfig: async () => ({
        assistant: 'claude',
        assistants: { claude: {}, codex: {}, pi: {} },
        commands: {},
        workflows: { autoResumeOnQuotaReset: true },
      }),
      getAgentProvider: () => {
        throw new Error('unexpected provider lookup');
      },
      readRecordedProviderDefaults: readRecordedRunDefaults,
      store: { getCodebaseEnvVars: async () => ({}) },
      sealRunConfig: sealWorkflowRunConfig,
      unsealRunConfig: unsealWorkflowRunConfig,
    };
    const cleanResumed = await prepareRunAiConfiguration(deps, workflow, '/p', {
      continuationRun: savedRun({ run_config: clean }),
    });
    const newerResumed = await prepareRunAiConfiguration(deps, workflow, '/p', {
      continuationRun: savedRun({ run_config: newer }),
    });
    expect(newerResumed.effectiveRunConfig).toEqual(cleanResumed.effectiveRunConfig);
    expect(newerResumed.effectiveRunConfig?.layer).toEqual(layer);
    expect(newerResumed.config).toEqual(cleanResumed.config);
    expect(newerResumed.aiProfile).toEqual(cleanResumed.aiProfile);
    expect(JSON.stringify(newerResumed)).not.toContain('later');
  });

  it('fails explicitly when persisted ciphertext is tampered with', () => {
    const input = parseWorkflowRunConfig(
      { env: { TOKEN: 'env-secret' } },
      { kind: 'http', label: 'inline' }
    );
    const metadata = sealWorkflowRunConfig(input.layer, input.source);
    expect(() =>
      unsealWorkflowRunConfig({ ...metadata, ciphertext: `${metadata.ciphertext.slice(0, -2)}xx` })
    ).toThrow('could not be decrypted');
  });

  it('reads a run config sealed before the quota keys were removed, without them', () => {
    // Written as an older binary sealed it: the layer carries keys this schema no longer has.
    const metadata = {
      version: 1 as const,
      ciphertext: encryptToken(
        JSON.stringify({
          workflows: {
            quotaFallbackDelayMs: 60_000,
            quotaMaxAttempts: 3,
            quotaDeadlineMs: 3_600_000,
            autoResumeOnQuotaReset: false,
          },
        }),
        getEncryptionKey()
      ),
      source: { kind: 'cli' as const, label: 'config.yaml' },
      keys: [
        'workflows.quotaFallbackDelayMs',
        'workflows.quotaMaxAttempts',
        'workflows.quotaDeadlineMs',
        'workflows.autoResumeOnQuotaReset',
      ],
    };
    expect(unsealWorkflowRunConfig(metadata)).toEqual({
      workflows: { autoResumeOnQuotaReset: false },
    });
  });

  it('loads a CLI YAML file through the strict parser', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'archon-run-config-'));
    const fixture = join(dir, 'config.minimax.yaml');
    try {
      await writeFile(
        fixture,
        'tiers:\n  small: { provider: pi, model: minimax/MiniMax-M3 }\ndocs:\n  path: handbook\n'
      );
      await expect(loadWorkflowRunConfigFile(fixture)).resolves.toMatchObject({
        source: { kind: 'cli', label: 'config.minimax.yaml' },
        layer: {
          tiers: { small: { provider: 'pi', model: 'minimax/MiniMax-M3' } },
          docsPath: 'handbook',
        },
      });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('refuses an unknown key in a CLI YAML file with the strict parser message', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'archon-run-config-'));
    const fixture = join(dir, 'config.yaml');
    try {
      await writeFile(fixture, 'mystery: true\ndocs:\n  path: handbook\n');
      await expect(loadWorkflowRunConfigFile(fixture)).rejects.toThrow(
        "Unknown run config key 'mystery'."
      );
      await writeFile(fixture, 'workflows:\n  laterPolicy: true\n');
      await expect(loadWorkflowRunConfigFile(fixture)).rejects.toThrow(
        "Invalid run config at 'workflows'"
      );
    } finally {
      await removeTempTree(dir);
    }
  });
});
