/**
 * The shape of `config.yaml`: one schema for `~/.archon/config.yaml` and one for a
 * repository's `.archon/config.yaml`. `GlobalConfig` and `RepoConfig` are derived from
 * them, and every reader takes its section from one parse (`config-file.ts`).
 *
 * Blocks another package owns are delegated, not restated: `assistants.<id>` to the
 * provider's own config schema, the repository `worktree` block to `@archon/isolation`,
 * and `forge` to `@archon/forge`, whose host callers validate it.
 */
import { z } from '@hono/zod-openapi';
import { worktreeConfigSchema } from '@archon/isolation/worktree-config';
import { WORKFLOW_STORE_KINDS } from '@archon/workflows/store';
import {
  rawAliasesConfigSchema,
  rawTiersConfigSchema,
} from '@archon/workflows/schemas/model-binding';
import {
  attentionNoticeRoutesSchema,
  type AssistantDefaultsConfig,
  githubAppConfigSchema,
  itemTrackerConfigSchema,
  platformStreamingSchema,
  retentionConfigSchema,
  workflowContinuationConfigSchema,
} from './config-types';

const isMap = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

/** Checked entry by entry by each provider's own config schema after the file parses. */
const assistantsSchema = z.custom<AssistantDefaultsConfig>(isMap, {
  message: 'expected a map of provider settings',
});

// One message for every failure (NaN, fraction, zero, negative), so an error states the rule.
const positiveIntRule = 'must be a positive whole number';
const positiveInt = z
  .number({ error: positiveIntRule })
  .int({ error: positiveIntRule })
  .min(1, { error: positiveIntRule });
const nonEmptyStrings = z.array(z.string().trim().min(1));

/** Container isolation backend settings (folder projects); repository overrides global per field. */
export const containerConfigSchema = z
  .object({
    /** Runner image tag; unset means `archon-runner:latest`. */
    image: z.string(),
    /** `none` disables egress; `bridge` is NAT. Host networking is never allowed. */
    network: z.enum(['bridge', 'none']),
    /** Hard memory cap in MiB (`docker run --memory`). */
    memoryMb: positiveInt,
    /** Process cap (`docker run --pids-limit`). */
    pidsLimit: positiveInt,
    /** Opt folder projects into the container backend without `--container`. */
    enabled: z.boolean(),
  })
  .partial();

/** Install-wide admission limits; only the global file sets them. */
export const concurrencyConfigSchema = z
  .object({
    /** Conversations served at once; `MAX_CONCURRENT_CONVERSATIONS` overrides it through this field. */
    maxConversations: positiveInt,
    /** Simultaneous attempts per provider registration ID. */
    providers: z.record(z.string(), positiveInt),
    /** Capacity per resource name; wins over a capacity a start declares. */
    resources: z.record(z.string(), positiveInt),
    /** Items that may be in work at the same time, per resource name. */
    items: z.record(z.string(), positiveInt),
    /** Run trees the install executes at once. */
    runs: positiveInt,
  })
  .partial();

/** Settings both files read. */
const sharedShape = {
  assistants: assistantsSchema,
  /** Named model aliases (`@<name>`), usable in `model:` fields. */
  aliases: rawAliasesConfigSchema,
  /** small/medium/large model presets. */
  tiers: rawTiersConfigSchema,
  /** Live tool attention and quota continuation policy. */
  workflows: workflowContinuationConfigSchema,
  container: containerConfigSchema,
};

export const globalConfigFileSchema = z
  .object({
    ...sharedShape,
    store: z.enum(WORKFLOW_STORE_KINDS),
    botName: z.string(),
    /** Default AI assistant; must name a registered provider (checked at merge). */
    defaultAssistant: z.string(),
    streaming: platformStreamingSchema,
    /** Chat routes told when a run needs attention. */
    attentionNotices: attentionNoticeRoutesSchema,
    itemTracker: itemTrackerConfigSchema,
    /** GitHub App token scope per project. */
    githubApp: githubAppConfigSchema,
    retention: retentionConfigSchema,
    /** Install-wide worktree defaults: only `linkFiles` is read here. */
    worktree: worktreeConfigSchema.pick({ linkFiles: true }),
    concurrency: concurrencyConfigSchema,
    /** Chat plugins run from a command. Each entry is checked when it is loaded, so a bad one stops only itself. */
    chat: z.object({ plugins: z.array(z.unknown()) }).partial(),
    /** Owned by `@archon/forge` (`forgePluginConfigSchema`), validated by its host callers. */
    forge: z.unknown(),
  })
  .partial();

export const repoConfigFileSchema = z
  .object({
    ...sharedShape,
    /** AI assistant for this repository; overrides the global default. */
    assistant: z.string(),
    commands: z
      .object({
        /** Extra command folder, relative to the repository root. */
        folder: z.string(),
      })
      .partial(),
    /** Owned by `@archon/isolation`; `validateWorktreeConfig` adds its cross-field checks. */
    worktree: worktreeConfigSchema,
    docs: z.object({ path: z.string() }).partial(),
    /** Per-project environment for workflow node processes. Can hold secrets. */
    // YAML reads an unquoted 3000 as a number, 1.10 as 1.1 and true as a boolean, so a
    // value that is not a string is refused rather than converted. The message never
    // repeats the value: env can hold secrets.
    env: z.record(
      z.string(),
      z.string({
        error: 'an env value must be a string; quote it in the YAML, for example "3000"',
      })
    ),
    /** Workflow names the console shows first for this project, in order. */
    recommendedWorkflows: nonEmptyStrings,
    defaults: z
      .object({
        loadDefaultCommands: z.boolean(),
        loadDefaultWorkflows: z.boolean(),
      })
      .partial(),
  })
  .partial();

export type ConfigFileScope = 'global' | 'repo';

export const configFileSchemas = {
  global: globalConfigFileSchema,
  repo: repoConfigFileSchema,
} as const;
