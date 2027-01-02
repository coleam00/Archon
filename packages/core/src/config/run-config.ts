import { missingProviderMessage, type ProviderDefaults } from '@archon/provider-contract';
import { providerRegistry } from '@archon/providers';
import { readFile } from 'node:fs/promises';
import { basename } from 'node:path';
import {
  getRegistration,
  InvalidProviderRunConfigError,
  isRegisteredProvider,
} from '@archon/providers';
import {
  aliasNameError,
  normalizeStrictRunModelPreset,
  RunModelPresetValidationError,
  type ModelAliasPreset,
} from '@archon/workflows/model-validation';
import {
  retiredQuotaPolicyError,
  workflowRunConfigLayerRecordSchema,
  workflowRunConfigLayerSchema,
  type WorkflowRunConfigInput,
  type WorkflowRunConfigLayer,
  type WorkflowRunConfigMetadata,
  type WorkflowRunConfigSource,
} from '@archon/workflows/schemas/run-config';
import { readWorkflowRunConfigMetadata } from '@archon/workflows/run-config';
import type {
  ItemRunConfig,
  ItemRunConfigDegraded,
} from '@archon/workflows/schemas/item-run-config';
import type { WorkflowItem } from '@archon/workflows/schemas/workflow-run';
import { decryptToken, encryptToken, getEncryptionKey } from '../utils/token-crypto';
import type { GlobalConfig, RepoConfig } from './config-types';
import { retiredPiCapError } from './retired-pi-cap';
import { isMissingPathError } from '@archon/paths/missing-path';
import { isRecord } from '@archon/paths/record';

type ConfigKey = keyof GlobalConfig | keyof RepoConfig;
type KeyClassification = { kind: 'runtime' } | { kind: 'unavailable'; reason: string };

const keyClassifications = {
  store: { kind: 'unavailable', reason: 'persistence is selected at install startup' },
  assistant: { kind: 'runtime' },
  defaultAssistant: { kind: 'runtime' },
  assistants: { kind: 'runtime' },
  aliases: { kind: 'runtime' },
  tiers: { kind: 'runtime' },
  workflows: { kind: 'runtime' },
  docs: { kind: 'runtime' },
  env: { kind: 'runtime' },
  commands: {
    kind: 'unavailable',
    reason: 'workflow and command discovery already ran before run dispatch',
  },
  defaults: {
    kind: 'unavailable',
    reason: 'default workflow and command discovery already ran before run dispatch',
  },
  worktree: {
    kind: 'unavailable',
    reason: 'worktree isolation and its base branch are resolved before run dispatch',
  },
  container: {
    kind: 'unavailable',
    reason: 'container isolation is resolved before run dispatch',
  },
  botName: {
    kind: 'unavailable',
    reason: 'the bot identity is process-scoped and has no per-run consumer',
  },
  streaming: {
    kind: 'unavailable',
    reason: 'platform response streaming is process-scoped and has no per-run consumer',
  },
  attentionNotices: {
    kind: 'unavailable',
    reason: 'attention notice routes are install-scoped and have no per-run consumer',
  },
  itemTracker: {
    kind: 'unavailable',
    reason: 'the item tracker is install-scoped and has no per-run consumer',
  },
  githubApp: {
    kind: 'unavailable',
    reason: 'GitHub App token scope is install-scoped and applied when a token is minted',
  },
  retention: {
    kind: 'unavailable',
    reason: 'run-file retention is install-scoped and has no per-run consumer',
  },
  concurrency: {
    kind: 'unavailable',
    reason: 'conversation concurrency is process-scoped and has no per-run consumer',
  },
  recommendedWorkflows: {
    kind: 'unavailable',
    reason: 'recommended workflows are listing-only and have no run consumer',
  },
  chat: {
    kind: 'unavailable',
    reason: 'chat plugins are install-scoped and loaded when the server starts',
  },
  forge: {
    kind: 'unavailable',
    reason: 'forge plugins are install-scoped and found before a run starts',
  },
} as const satisfies Record<ConfigKey, KeyClassification>;

export const workflowRunConfigKeys = Object.entries(keyClassifications)
  .filter(([, classification]) => classification.kind === 'runtime')
  .map(([key]) => key);

/** A run config that cannot be used until somebody changes the file, the values or the record. */
export class InvalidRunConfigError extends Error {
  override name = 'InvalidRunConfigError';
}

function validationError(error: { issues: { path: PropertyKey[]; message: string }[] }): Error {
  const issue = error.issues[0];
  const path = issue?.path.length ? issue.path.map(String).join('.') : 'document';
  return new InvalidRunConfigError(
    `Invalid run config at '${path}': ${issue?.message ?? 'invalid value'}`
  );
}

function assertRegisteredProvider(provider: string, path: string): void {
  if (isRegisteredProvider(provider)) return;
  throw new InvalidRunConfigError(
    `Invalid run config at '${path}': ${missingProviderMessage(providerRegistry, provider)}`
  );
}

function normalizePreset(path: string, preset: ModelAliasPreset): ModelAliasPreset {
  try {
    return normalizeStrictRunModelPreset(providerRegistry, preset);
  } catch (error) {
    if (!(error instanceof RunModelPresetValidationError)) throw error;
    const issuePath = `${path}.${error.issue.field}`;
    throw new InvalidRunConfigError(`Invalid run config at '${issuePath}': ${error.message}.`);
  }
}

function parseAssistantDefaults(
  provider: string,
  defaults: ProviderDefaults
): Record<string, unknown> {
  assertRegisteredProvider(provider, `assistants.${provider}`);
  try {
    return getRegistration(provider).parseConfig(defaults, 'run');
  } catch (error) {
    if (!(error instanceof InvalidProviderRunConfigError)) throw error;
    const suffix = error.fieldPath ? `.${error.fieldPath}` : '';
    throw new InvalidRunConfigError(
      `Invalid run config at 'assistants.${provider}${suffix}': ${error.message}.`
    );
  }
}

function normalizeAssistants(
  assistants: NonNullable<WorkflowRunConfigLayer['assistants']>
): Record<string, Record<string, unknown>> {
  const normalized: Record<string, Record<string, unknown>> = {};
  for (const [provider, defaults] of Object.entries(assistants)) {
    normalized[provider] = parseAssistantDefaults(provider, defaults);
  }
  return normalized;
}

function normalizePresets(
  section: 'tiers' | 'aliases',
  presets: Record<string, ModelAliasPreset>
): Record<string, ModelAliasPreset> {
  return Object.fromEntries(
    Object.entries(presets).map(([name, preset]) => [
      name,
      normalizePreset(`${section}.${name}`, preset),
    ])
  );
}

/** Validate and normalize constraints owned by the live provider registry and lifecycle. */
export function normalizeRunConfigSemantics(layer: WorkflowRunConfigLayer): WorkflowRunConfigLayer {
  if (layer.assistant !== undefined) {
    assertRegisteredProvider(layer.assistant, 'assistant');
  }
  return {
    ...layer,
    ...(layer.assistants === undefined
      ? {}
      : { assistants: normalizeAssistants(layer.assistants) }),
    ...(layer.tiers === undefined ? {} : { tiers: normalizePresets('tiers', layer.tiers) }),
    ...(layer.aliases === undefined ? {} : { aliases: normalizePresets('aliases', layer.aliases) }),
  };
}

/** Parse one explicitly selected sparse run config. Unlike shared config loading, this is fail-fast. */
export function parseWorkflowRunConfig(
  value: unknown,
  source: WorkflowRunConfigSource
): WorkflowRunConfigInput {
  if (!isRecord(value)) {
    throw new InvalidRunConfigError("Invalid run config at 'document': expected an object");
  }

  // Before the key check, which refuses a `concurrency` key first: a config with both would
  // otherwise never be told where the Pi limit goes.
  const retiredPiCap = retiredPiCapError(value.assistants);
  if (retiredPiCap) {
    // Only a `cli` source is a file; an inline layer's label is no name an operator gave.
    const file = source.kind === 'cli' ? ` '${source.label}'` : '';
    throw new InvalidRunConfigError(
      `Invalid run config${file} at 'assistants.pi.maxConcurrent': ${retiredPiCap}`
    );
  }
  assertRunConfigKeys(value);
  const docs = value.docs;
  assertRunConfigDocs(docs);
  assertRunConfigAliasNames(value.aliases);
  const retired = retiredQuotaPolicyError(value.workflows);
  if (retired) throw new InvalidRunConfigError(`Invalid run config at 'workflows': ${retired}`);
  const candidate = runConfigCandidate(value, docs);
  const parsed = workflowRunConfigLayerSchema.safeParse(candidate);
  if (!parsed.success) throw validationError(parsed.error);
  return { layer: normalizeRunConfigSemantics(parsed.data), source };
}

function assertRunConfigKeys(value: Record<string, unknown>): void {
  for (const key of Object.keys(value)) {
    const classification = keyClassifications[key as ConfigKey] as KeyClassification | undefined;
    if (!classification) {
      throw new InvalidRunConfigError(`Unknown run config key '${key}'.`);
    }
    if (classification.kind === 'unavailable') {
      throw new InvalidRunConfigError(
        `Run config key '${key}' cannot apply: ${classification.reason}.`
      );
    }
  }

  if (value.assistant !== undefined && value.defaultAssistant !== undefined) {
    throw new InvalidRunConfigError(
      "Run config cannot set both 'assistant' and 'defaultAssistant'; use one spelling."
    );
  }
}

/**
 * A run config is admitted under the alias-name rule every other surface applies. The
 * layer schema keeps a looser key check because it also reads recorded run metadata,
 * which must stay readable when the rule tightens.
 */
function assertRunConfigAliasNames(aliases: unknown): void {
  if (!isRecord(aliases)) return;
  for (const name of Object.keys(aliases)) {
    const error = aliasNameError(name);
    if (error !== null)
      throw new InvalidRunConfigError(`Invalid run config at 'aliases.${name}': ${error}`);
  }
}

function assertRunConfigDocs(docs: unknown): asserts docs is Record<string, unknown> | undefined {
  if (docs !== undefined) {
    if (!isRecord(docs)) {
      throw new InvalidRunConfigError("Invalid run config at 'docs': expected an object");
    }
    const unknownDocsKey = Object.keys(docs).find(key => key !== 'path');
    if (unknownDocsKey) {
      throw new InvalidRunConfigError(`Unknown run config key 'docs.${unknownDocsKey}'.`);
    }
  }
}

function runConfigCandidate(
  value: Record<string, unknown>,
  docs: Record<string, unknown> | undefined
) {
  return {
    ...(value.assistant !== undefined || value.defaultAssistant !== undefined
      ? { assistant: value.assistant ?? value.defaultAssistant }
      : {}),
    ...(value.assistants !== undefined ? { assistants: value.assistants } : {}),
    ...(value.aliases !== undefined ? { aliases: value.aliases } : {}),
    ...(value.tiers !== undefined ? { tiers: value.tiers } : {}),
    ...(value.workflows !== undefined ? { workflows: value.workflows } : {}),
    ...(isRecord(docs) && docs.path !== undefined ? { docsPath: docs.path } : {}),
    ...(value.env !== undefined ? { envVars: value.env } : {}),
  };
}

export async function loadWorkflowRunConfigFile(path: string): Promise<WorkflowRunConfigInput> {
  let content: string;
  try {
    content = await readFile(path, 'utf8');
  } catch (error) {
    const unread = `Unable to read run config '${path}': ${(error as Error).message}`;
    if (isMissingPathError(error)) throw new InvalidRunConfigError(unread, { cause: error });
    throw new Error(unread, { cause: error });
  }
  let value: unknown;
  try {
    value = Bun.YAML.parse(content);
  } catch (error) {
    throw new InvalidRunConfigError(
      `Invalid YAML in run config '${path}': ${(error as Error).message}`
    );
  }
  return parseWorkflowRunConfig(value ?? {}, { kind: 'cli', label: basename(path) });
}

function serializeLayer(layer: WorkflowRunConfigLayer): string {
  return JSON.stringify(workflowRunConfigLayerSchema.parse(layer));
}

function configuredKeyPaths(layer: WorkflowRunConfigLayer): string[] {
  const paths: string[] = [];
  if (layer.assistant !== undefined) paths.push('assistant');
  paths.push(...assistantKeyPaths(layer.assistants ?? {}));
  for (const name of Object.keys(layer.aliases ?? {})) paths.push(`aliases.${name}`);
  for (const name of Object.keys(layer.tiers ?? {})) paths.push(`tiers.${name}`);
  for (const field of Object.keys(layer.workflows ?? {})) paths.push(`workflows.${field}`);
  if (layer.docsPath !== undefined) paths.push('docs.path');
  for (const name of Object.keys(layer.envVars ?? {})) paths.push(`env.${name}`);
  return paths.sort();
}

function assistantKeyPaths(
  assistants: NonNullable<WorkflowRunConfigLayer['assistants']>
): string[] {
  const paths: string[] = [];
  for (const [provider, defaults] of Object.entries(assistants)) {
    const fields = Object.keys(defaults);
    if (fields.length === 0) paths.push(`assistants.${provider}`);
    else for (const field of fields) paths.push(`assistants.${provider}.${field}`);
  }
  return paths;
}

export function sealWorkflowRunConfig(
  layer: WorkflowRunConfigLayer,
  source: WorkflowRunConfigSource
): WorkflowRunConfigMetadata {
  const plaintext = serializeLayer(layer);
  const ciphertext = encryptToken(plaintext, getEncryptionKey());
  return {
    version: 1,
    ciphertext,
    source,
    keys: configuredKeyPaths(layer),
  };
}

/** Decrypt and structurally validate a sealed layer, before its provider semantics. */
function unsealWorkflowRunConfigStructure(
  metadata: WorkflowRunConfigMetadata
): WorkflowRunConfigLayer {
  let plaintext: string;
  try {
    plaintext = decryptToken(metadata.ciphertext, getEncryptionKey());
  } catch {
    throw new InvalidRunConfigError('Workflow run config could not be decrypted.');
  }
  let value: unknown;
  try {
    value = JSON.parse(plaintext) as unknown;
  } catch {
    throw new InvalidRunConfigError('Workflow run config payload is not valid JSON.');
  }
  const parsed = workflowRunConfigLayerRecordSchema.safeParse(value);
  if (!parsed.success) throw new InvalidRunConfigError('Workflow run config payload is invalid.');
  return parsed.data;
}

export function unsealWorkflowRunConfig(
  metadata: WorkflowRunConfigMetadata
): WorkflowRunConfigLayer {
  return normalizeRunConfigSemantics(unsealWorkflowRunConfigStructure(metadata));
}

/**
 * The run config another run was started with, for `--config-from-run`. A run started
 * without one returns undefined: it ran on the install's config alone, so the new launch
 * does too. The source label names the run it came from.
 */
export function workflowRunConfigFromRun(run: {
  id: string;
  metadata?: Record<string, unknown>;
}): WorkflowRunConfigInput | undefined {
  const sealed = readWorkflowRunConfigMetadata(run.metadata);
  if (!sealed) return undefined;
  return {
    layer: unsealWorkflowRunConfig(sealed),
    source: { kind: sealed.source.kind, label: `run ${run.id} (${sealed.source.label})` },
  };
}

/**
 * The run config an item's start carries when it names none: the one recorded on the item
 * (`remote_agent_item_run_configs`), labelled `item <key> (<label>)` so the new run records
 * where it came from. Undefined when the item records none. An unreadable record throws:
 * starting without it would silently run on a config the item may have left.
 */
export function itemRunConfig(
  item: Pick<WorkflowItem, 'key'>,
  record: ItemRunConfig | ItemRunConfigDegraded | null
): WorkflowRunConfigInput | undefined {
  if (record === null) return undefined;
  if ('type' in record) {
    throw new InvalidRunConfigError(
      `The run config recorded on item '${item.key}' cannot be read, so the config the item runs on is unknown. ` +
        'Set it again with `archon workflow config`.'
    );
  }
  return {
    layer: unsealWorkflowRunConfig(record.config),
    source: {
      kind: record.config.source.kind,
      label: `item ${item.key} (${record.config.source.label})`,
    },
  };
}
