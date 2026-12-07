/**
 * Read-only view of Pi's model catalog (built-in models.dev snapshot merged
 * with the user's ~/.pi/agent/models.json). Serves the console's cost/speed
 * hint next to tier models. Catalog refresh is independent of settings saves.
 *
 * The Pi SDK is loaded lazily (same constraint as provider.ts — the SDK's
 * config.js reads a package.json at module init, which crashes inside a
 * compiled binary without the PI_PACKAGE_DIR shim).
 */
import { isEffortRung, ProviderDiagnosticError, type EffortRung } from '@archon/provider-contract';
import { ensurePiPackageDirShim } from './sdk-setup';

/** One Pi catalog entry — metadata only, no credentials. */
export interface PiModelInfo {
  /** Full Archon model ref as used in `model:` fields: '<pi-provider>/<model-id>' */
  ref: string;
  provider: string;
  id: string;
  name: string;
  reasoning: boolean;
  effortLevels: EffortRung[];
  /** USD per million tokens. */
  cost: { input: number; output: number };
  contextWindow: number;
}

/** Read the current SDK snapshot and local custom models without requesting inference. */
export async function listPiModels(signal: AbortSignal): Promise<PiModelInfo[]> {
  signal.throwIfAborted();
  ensurePiPackageDirShim();
  const [piCodingAgent, { getSupportedThinkingLevels }] = await Promise.all([
    import('@earendil-works/pi-coding-agent'),
    import('@earendil-works/pi-ai/models'),
  ]);
  signal.throwIfAborted();
  const modelRuntime = await piCodingAgent.ModelRuntime.create({ signal });
  signal.throwIfAborted();
  // The SDK can return a partial catalog and report an error that quotes credential-bearing JSON.
  if (modelRuntime.getError()) {
    throw new ProviderDiagnosticError(
      'invalid_model_config',
      'Pi reported an error while loading its model catalog'
    );
  }
  return modelRuntime.getModels().map(m => ({
    ref: `${m.provider}/${m.id}`,
    provider: m.provider,
    id: m.id,
    name: m.name,
    reasoning: m.reasoning,
    effortLevels: getSupportedThinkingLevels(m).filter(level => isEffortRung(level)),
    cost: { input: m.cost.input, output: m.cost.output },
    contextWindow: m.contextWindow,
  }));
}
