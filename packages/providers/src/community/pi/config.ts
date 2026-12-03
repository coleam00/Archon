import {
  snapshotConfigSchema,
  type PiExtensionPosture,
  type ProviderConfigScope,
} from '@archon/provider-contract';
import { z } from 'zod';
import { parseConfigLenient, parseConfigSchema } from '../../shared/run-config';
import { piModelRefSchema } from './model-ref';

/**
 * Per-node override of Pi extension posture, keyed by workflow node id
 * (`nodeConfig.nodeId`). Lets install-wide extension settings be scoped to the
 * node that actually plays that role — e.g. only the planner node gets
 * plannotator's `plan` flag and a UI-capable context, while an `implement`
 * node runs headless without the planning-mode edit guard (issue #2073).
 *
 * The overrides share the SDK-free `PiExtensionPosture` contract.
 * `extensionFlags` is shallow-merged over the assistant-level flags (node
 * wins); set a flag to `false` to negate an inherited `true`. Merge and
 * precedence semantics live in {@link resolvePiExtensionSettings}.
 */
export type PiNodeOverride = PiExtensionPosture;

/**
 * The largest deadline Pi's shell tools accept, in milliseconds.
 *
 * Pi rejects a `timeout` above it before spawning anything, and the rejection is a throw from
 * `resolveTimeoutMs`, so every command a node runs would fail with "Invalid timeout: maximum is
 * N seconds" rather than one bad command ending. The SDK does not export the bound
 * (`MAX_TIMEOUT_MS` is module-local in its shell tool), so this copy is held to it by a test
 * that runs a command at exactly this deadline: Pi's own check accepts it or the test fails.
 */
export const PI_SHELL_TIMEOUT_MAX_MS = 2_147_483_647;

/** Effective extension posture for one sendQuery call. */
export interface PiExtensionSettings {
  enableExtensions: boolean;
  interactive: boolean;
  extensionFlags: Record<string, boolean | string> | undefined;
}

/**
 * Resolve the effective extension posture for a node across three layers, in
 * ascending precedence:
 *   1. assistant-level defaults (`assistants.pi.*`)
 *   2. install-level config override (`assistants.pi.nodes.<nodeId>`, #2124)
 *   3. portable node-YAML override (the workflow node's `pi:` block, #2133)
 *
 * The node-YAML layer wins because it travels with the workflow and is what the
 * author actually sees; the config map stays as the per-install escape hatch.
 * Calls without a node id (direct chat) get only the assistant-level defaults
 * and ignore both override layers — `nodeYaml` is undefined there too.
 *
 * Node ids are matched verbatim across all workflows for the config-map layer —
 * treat them as role names (`plan`, `implement`) when scoping extension behavior.
 */
export function resolvePiExtensionSettings(
  config: PiProviderDefaults,
  nodeId: string | undefined,
  nodeYaml?: PiNodeOverride
): PiExtensionSettings {
  const configOverride = nodeId !== undefined ? config.nodes?.[nodeId] : undefined;
  const enableExtensions =
    nodeYaml?.enableExtensions ??
    configOverride?.enableExtensions ??
    config.enableExtensions !== false;
  // Clamp to false without extensions: nothing consumes hasUI without a runner.
  const interactive =
    enableExtensions &&
    (nodeYaml?.interactive ?? configOverride?.interactive ?? config.interactive !== false);
  // Shallow-merge flags across all three layers, later layers winning per key —
  // so a node-YAML `plan: false` negates an assistant-level `plan: true`.
  const merged = {
    ...config.extensionFlags,
    ...configOverride?.extensionFlags,
    ...nodeYaml?.extensionFlags,
  };
  const extensionFlags = Object.keys(merged).length > 0 ? merged : undefined;
  return { enableExtensions, interactive, extensionFlags };
}

const extensionFields = {
  enableExtensions: z.boolean().optional(),
  interactive: z.boolean().optional(),
  extensionFlags: z.record(z.string(), z.union([z.boolean(), z.string()])).optional(),
};
const portableFields = {
  /** Default model ref in '<pi-provider-id>/<model-id>' format, e.g. 'google/gemini-2.5-pro' */
  model: piModelRefSchema.optional(),
  ...extensionFields,
  nodes: z.record(z.string(), z.strictObject(extensionFields)).optional(),
  /**
   * A deadline, in milliseconds, for every shell command a Pi node runs: a `bash` (or
   * `powershell`) call that names no timeout of its own is given this one, and a command that
   * names one keeps it.
   *
   * Pi's shell tools have no default timeout, and an open tool call suspends the node's idle
   * watchdog, so a command that never returns — a blocked pipe, a FIFO open, a read on a terminal
   * — holds the node until the run is abandoned. With this set, the command ends as a tool error
   * ("Command timed out after N seconds"), which the agent sees and can work around, and the turn
   * survives. Unset is Pi's own behaviour and is the default.
   */
  shellTimeoutMs: z.number().int().positive().max(PI_SHELL_TIMEOUT_MAX_MS).optional(),
};
const processFields = {
  /**
   * Environment variables injected into `process.env` at session start so
   * in-process extensions (which read `process.env` directly) pick them up.
   * Existing `process.env` entries are NOT overridden — shell env wins over
   * config. Use for extension-config vars like `PLANNOTATOR_REMOTE=1` that
   * must be present before the extension's `session_start` hook runs.
   *
   * Note: this differs from `requestOptions.env` (codebase-scoped env vars),
   * which is per-request and only injected into bash subprocesses. Use
   * codebase env vars for secrets that vary per project; use `assistants.pi.env`
   * for extension wiring that's global to the Pi provider.
   */
  env: z.record(z.string(), z.string()).optional(),
  /**
   * Install-wide cap on simultaneous Pi provider attempts. Provider admission in
   * core reads it from `~/.archon/config.yaml` at every attempt and enforces it
   * across all Archon processes; extra attempts wait for a slot. Pi backends do
   * not throttle concurrent requests, so large parallel batches without a cap
   * hit rate limits. Omit for no Pi cap.
   */
  maxConcurrent: z.number().int().positive().optional(),
};
export const configSchemas = {
  install: z.strictObject({ ...portableFields, ...processFields }),
  run: z.strictObject({
    ...portableFields,
    env: z
      .never({ error: 'Pi extension environment mutates process.env and is process-scoped' })
      .optional(),
    maxConcurrent: z
      .never({
        error:
          'Pi concurrency is an install-wide cap that provider admission enforces across processes',
      })
      .optional(),
  }),
  snapshot: snapshotConfigSchema(portableFields, processFields),
};

/** Assistant-level Pi defaults plus optional per-node overrides (`nodes.<id>`). */
export type PiProviderDefaults = z.output<typeof configSchemas.install>;

/** Parse raw assistantConfig into typed Pi defaults, dropping invalid values. */
export function parsePiConfig(raw: Record<string, unknown>): PiProviderDefaults {
  return parseConfigLenient(configSchemas.install, raw, 'pi');
}

export function parsePiConfigStrict(
  raw: Record<string, unknown>,
  scope: ProviderConfigScope
): PiProviderDefaults {
  return parseConfigSchema(configSchemas[scope], raw);
}
