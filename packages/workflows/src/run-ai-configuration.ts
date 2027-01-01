import { requireProvider, type ProviderRegistry } from '@archon/provider-contract';
import type { WorkflowConfig, WorkflowDeps } from './deps';
import {
  readRunModelBindingsMetadata,
  type ResolvedAiProfile,
  type ResolvedRunModelOverrides,
} from './model-validation';
import {
  runAiConfigurationSnapshotSchema,
  RUN_AI_CONFIGURATION_METADATA_KEY,
  type RunAiConfigurationSnapshot,
} from './schemas/run-ai-configuration';
import { RunPreflightRefusedError } from './run-preflight-refusal';

export { RUN_AI_CONFIGURATION_METADATA_KEY } from './schemas/run-ai-configuration';

/** The AI configuration a run recorded cannot be restored on this install. */
class RecordedAiConfigurationError extends RunPreflightRefusedError {
  override readonly name = 'RecordedAiConfigurationError';
}

export function createRunAiConfigurationSnapshot(
  providers: ProviderRegistry,
  config: WorkflowConfig,
  baseAiProfile: ResolvedAiProfile,
  modelOverrides: ResolvedRunModelOverrides
): RunAiConfigurationSnapshot {
  // The snapshot is persisted as JSON run metadata, so an unset default
  // assistant is omitted rather than recorded as `undefined`.
  return structuredClone(
    runAiConfigurationSnapshotSchema.parse({
      version: 1,
      ...(config.assistant !== undefined ? { assistant: config.assistant } : {}),
      assistants: Object.fromEntries(
        providers
          .list()
          .map(provider => [
            provider.id,
            provider.parseConfig(config.assistants[provider.id] ?? {}, 'snapshot'),
          ])
      ),
      baseAiProfile,
      modelOverrides,
    })
  );
}

export function readRunAiConfigurationSnapshot(
  {
    providers,
    readRecordedProviderDefaults,
  }: Pick<WorkflowDeps, 'providers' | 'readRecordedProviderDefaults'>,
  metadata: Record<string, unknown> | undefined
): RunAiConfigurationSnapshot | undefined {
  if (!metadata || !Object.hasOwn(metadata, RUN_AI_CONFIGURATION_METADATA_KEY)) return undefined;
  const parsed = runAiConfigurationSnapshotSchema.safeParse(
    metadata[RUN_AI_CONFIGURATION_METADATA_KEY]
  );
  if (!parsed.success)
    throw new RecordedAiConfigurationError('Invalid recorded run AI configuration.');
  try {
    readRunModelBindingsMetadata(providers, {
      model_bindings: {
        overrides: parsed.data.modelOverrides,
        effective: { defaultProvider: parsed.data.baseAiProfile.defaultProvider, aliases: {} },
      },
    });
    // Returned without the provider settings the host reads as unknown, so none reaches the
    // run or a snapshot recorded from it; the rest stays as recorded, the input `run` reads.
    // Without the host's reader every key must pass `run`, as before tolerance existed.
    const readDefaults =
      readRecordedProviderDefaults ??
      ((provider, defaults) => (provider.parseConfig(defaults, 'run'), defaults));
    const assistants: Record<string, unknown> = {};
    for (const [provider, defaults] of Object.entries(parsed.data.assistants)) {
      // Earlier releases listed every bundled provider, including ones removed since recording.
      const registration = providers.get(provider);
      if (!registration) continue;
      assistants[provider] = readDefaults(registration, defaults);
    }
    return {
      ...parsed.data,
      assistants: runAiConfigurationSnapshotSchema.shape.assistants.parse(assistants),
    };
  } catch {
    throw new RecordedAiConfigurationError(
      'Recorded run AI configuration has unavailable or invalid provider defaults.'
    );
  }
}

export function restoreRunAiConfigurationDefaults(
  providers: ProviderRegistry,
  config: WorkflowConfig,
  snapshot: RunAiConfigurationSnapshot
): void {
  const assistants: WorkflowConfig['assistants'] = { claude: {}, codex: {} };
  for (const [provider, saved] of Object.entries(snapshot.assistants)) {
    const registration = requireProvider(providers, provider);
    const current = registration.parseConfig(config.assistants[provider] ?? {}, 'install');
    const projected = registration.parseConfig(current, 'snapshot');
    const live = Object.fromEntries(
      Object.entries(current).filter(([key]) => !Object.hasOwn(projected, key))
    );
    assistants[provider] = { ...live, ...registration.parseConfig(saved, 'run') };
  }
  config.assistant = snapshot.assistant;
  config.assistants = assistants;
}
