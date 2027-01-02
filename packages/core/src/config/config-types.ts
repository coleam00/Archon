import type { ResolvedWorkflowPolicy } from '@archon/workflows/schemas/run-config';
/**
 * Configuration types for Archon YAML config files
 *
 * Two levels:
 * - Global: ~/.archon/config.yaml (user preferences)
 * - Repository: .archon/config.yaml (project settings)
 */
import { z } from '@hono/zod-openapi';
import type { SettingsBase } from '@archon/isolation/worktree-config';
import { identityPlatformSchema } from '../schemas/user';
import type {
  containerConfigSchema,
  globalConfigFileSchema,
  repoConfigFileSchema,
} from './config-schema';

export const streamingModeSchema = z.enum(['stream', 'batch']);
export const platformStreamingSchema = z.record(identityPlatformSchema, streamingModeSchema);
export type PlatformStreaming = z.infer<typeof platformStreamingSchema>;

/** An install-level chat route for attention notices. `destination` is opaque to Archon. */
export const attentionNoticeRouteSchema = z.object({
  platform: identityPlatformSchema,
  destination: z.string().min(1),
});
export type AttentionNoticeRoute = z.infer<typeof attentionNoticeRouteSchema>;
/** The id a route's ledger rows and health entry carry; a platform cannot contain ':'. */
export function attentionNoticeRouteId(route: AttentionNoticeRoute): string {
  return `${route.platform}:${route.destination}`;
}
export const attentionNoticeRoutesSchema = z
  .array(attentionNoticeRouteSchema)
  .superRefine((routes, ctx) => {
    const seen = new Set<string>();
    for (const [index, route] of routes.entries()) {
      const id = attentionNoticeRouteId(route);
      // Config errors never repeat values: the destination can identify a person or channel.
      if (seen.has(id))
        ctx.addIssue({ code: 'custom', path: [index], message: 'duplicates an earlier route' });
      seen.add(id);
    }
  });

/**
 * Item keys under `prefix` name a tracker subject of `kind`: the rest of the key is its
 * number. `issue-` with kind `issue` maps item `issue-5688` to issue 5688.
 */
const trackerKeyRuleSchema = z.object({
  prefix: z.string().min(1),
  kind: z.enum(['issue', 'pr']),
});
const trackedProjectSchema = z.object({
  /** The engine's project key, as `GET /api/items` shows it. */
  project: z.string().min(1),
  /** The repository on the forge; the forge plugin contract validates its form. */
  repo: z.object({ host: z.string().min(1), path: z.string().min(1) }),
  keys: z
    .array(trackerKeyRuleSchema)
    .min(1)
    .superRefine((rules, ctx) => {
      // A key must match at most one rule, so no prefix may start another.
      for (const [index, rule] of rules.entries()) {
        const other = rules.findIndex(
          (candidate, at) => at !== index && rule.prefix.startsWith(candidate.prefix)
        );
        if (other !== -1)
          ctx.addIssue({
            code: 'custom',
            path: [index, 'prefix'],
            message: `overlaps the prefix of rule ${other}`,
          });
      }
    }),
});
export type TrackedProject = z.infer<typeof trackedProjectSchema>;
export const itemTrackerConfigSchema = z.object({
  /** Cost and token counts on the status comment. Off unless true. */
  includeUsage: z.boolean().default(false),
  projects: z
    .array(trackedProjectSchema)
    .min(1)
    .superRefine((projects, ctx) => {
      const seen = new Set<string>();
      for (const [index, project] of projects.entries()) {
        if (seen.has(project.project))
          ctx.addIssue({
            code: 'custom',
            path: [index, 'project'],
            message: 'duplicates an earlier project',
          });
        seen.add(project.project);
      }
    }),
});
export type ItemTrackerConfig = z.infer<typeof itemTrackerConfigSchema>;

/**
 * A project a token reach is configured for: a repository project as `owner/repo`, in the
 * characters GitHub allows in each part, or a folder project as `_folder/<slug>`, its
 * storage key (the lowercase slug of its name).
 */
const tokenProjectKeySchema = z
  .string()
  .regex(/^([A-Za-z0-9-]+\/[A-Za-z0-9._-]+|_folder\/[a-z0-9._-]+)$/, {
    error: 'must be owner/repo or _folder/<slug>',
  });

/** A listed repository, or `owner/*` for every repository the owner's installation reaches. */
const githubReachEntrySchema = z
  .string()
  .regex(/^[A-Za-z0-9-]+\/([A-Za-z0-9._-]+|\*)$/, { error: 'must be owner/repo or owner/*' });

/**
 * GitHub App settings. `tokenRepositories` maps a project to the repositories its
 * installation tokens may reach; `owner/*` names every repository that owner's installation
 * can reach. A repository project, keyed `owner/repo`, always reaches its own repository and
 * without an entry only that. A folder project, keyed `_folder/<slug>`, has no repository of
 * its own: its list is all it reaches, and without an entry it gets nothing. Global-only, so a
 * repository cannot widen its own credential.
 */
export const githubAppConfigSchema = z
  .object({
    tokenRepositories: z
      .record(tokenProjectKeySchema, z.array(githubReachEntrySchema))
      .superRefine((entries, ctx) => {
        // GitHub names are case-insensitive, so two spellings would be one project.
        const seen = new Set<string>();
        for (const key of Object.keys(entries)) {
          const folded = key.toLowerCase();
          if (seen.has(folded))
            ctx.addIssue({ code: 'custom', path: [key], message: 'duplicates an earlier project' });
          seen.add(folded);
        }
      }),
  })
  .partial();
export type GitHubAppSettings = z.infer<typeof githubAppConfigSchema>;

/**
 * Run-file retention: how many days an ended run keeps its frozen workflow source,
 * artifacts and log before `archon serve` and `archon workflow wake --watch` remove them.
 * The run's row and events stay. `false` turns retention off; 0 is refused, since it would
 * read as "remove at once". Absent means `DEFAULT_RETENTION_DAYS` (`retention-config.ts`).
 */
export const retentionConfigSchema = z
  .object({ days: z.union([z.number().int().min(1), z.literal(false)]).optional() })
  // Strict: a misspelled `days: false` must refuse the config, not leave retention on.
  .strict();

/**
 * Global configuration (non-secret user preferences)
 * Located at ~/.archon/config.yaml
 */

// Provider config defaults — each type is derived from its provider's config
// schema and re-exported through @archon/providers/types.
import type {
  ClaudeProviderDefaults,
  CodexProviderDefaults,
  PiProviderDefaults,
  ProviderDefaultsMap,
} from '@archon/providers/types';
import type { RawAliasesConfig, RawTiersConfig } from '@archon/workflows/model-validation';
import {
  workflowInstallContinuationConfigSchema,
  type WorkflowContinuationConfig,
} from '@archon/workflows/schemas/run-config';

export type {
  ClaudeProviderDefaults,
  CodexProviderDefaults,
  PiProviderDefaults,
  ProviderDefaultsMap,
};
export type { RawAliasesConfig, RawTiersConfig };

/**
 * Intersection type: generic `ProviderDefaultsMap` (any string key) with
 * typed built-in entries.
 *
 * The built-in entries exist ONLY to give call sites like
 * `config.assistants.claude.model` IDE autocomplete without `as` casts.
 * They do NOT provide parser safety (each provider's `parseXxxConfig`
 * already takes `Record<string, unknown>` and defends itself).
 *
 * Community providers should NOT be added here — they live behind the
 * generic `[string]` index. Adding a new community provider must not
 * require a core-package type change.
 */
export type AssistantDefaultsConfig = ProviderDefaultsMap & {
  claude?: ClaudeProviderDefaults;
  codex?: CodexProviderDefaults;
};

/**
 * Required variant — built-ins are always present after `loadConfig`.
 *
 * `getDefaults()` seeds every registered provider (built-in + community)
 * with `{}`, so community providers appear in the map too — just typed as
 * `ProviderDefaults` via the generic index rather than a specific shape.
 * `getDefaults()` also seeds claude and codex, so their slots exist even when
 * a release binary has not installed those providers.
 */
export type AssistantDefaults = ProviderDefaultsMap & {
  claude: ClaudeProviderDefaults;
  codex: CodexProviderDefaults;
};

/** Container isolation backend settings (folder projects); defaults apply where it is consumed. */
export type ContainerConfig = z.output<typeof containerConfigSchema>;

/** `~/.archon/config.yaml`, as `globalConfigFileSchema` reads it. */
export type GlobalConfig = z.output<typeof globalConfigFileSchema>;

// Ordinary global/repo config remains forward-compatible: unlike the explicitly
// selected run layer, it strips extension keys it does not understand yet.
export const workflowContinuationConfigSchema = workflowInstallContinuationConfigSchema.strip();
export type { WorkflowContinuationConfig };

/** A repository's `.archon/config.yaml`, as `repoConfigFileSchema` reads it. */
export type RepoConfig = z.output<typeof repoConfigFileSchema>;

/**
 * Merged configuration (global + repo + env vars)
 * Environment variables take precedence
 */
export interface MergedConfig {
  botName: string;
  assistant: string | undefined;
  assistants: AssistantDefaults;
  /**
   * Merged aliases (repo > global). Used by buildAiProfile at execution time.
   * Undefined when no aliases are configured anywhere.
   */
  aliases?: RawAliasesConfig;
  /**
   * Merged model tiers (repo > global). Used by buildAiProfile at execution time.
   * Undefined when no tiers are configured anywhere.
   */
  tiers?: RawTiersConfig;
  /** The names in `aliases` and `tiers` that the repo config sets; the others are global. */
  projectBindings: string[];
  streaming: PlatformStreaming;
  attentionNotices: AttentionNoticeRoute[];
  itemTracker?: ItemTrackerConfig;
  concurrency: {
    maxConversations: number;
  };
  workflows: ResolvedWorkflowPolicy;
  commands: {
    /**
     * Additional command folder to search (relative to repo root)
     * Searched after .archon/commands/ but before .claude/commands/
     */
    folder?: string;
  };
  defaults: {
    loadDefaultCommands: boolean;
    loadDefaultWorkflows: boolean;
  };
  /**
   * Base branch from repo config (worktree.baseBranch).
   * Used for $BASE_BRANCH substitution in workflow commands.
   * When undefined, workflows referencing $BASE_BRANCH will fail with an error.
   */
  baseBranch?: string;
  /**
   * Git remote name from repo config (worktree.remote).
   * When undefined, callers auto-detect at runtime via getDefaultRemote(); none
   * falls back to an 'origin' that does not exist. Merge cleanup accepts only an
   * existing origin and keeps the worktrees of a repository without one.
   */
  remote?: string;
  /**
   * Docs directory path from repo config (docs.path).
   * Used for $DOCS_DIR substitution in workflow commands.
   * @default 'docs/'
   */
  docsPath?: string;
  /**
   * Merged per-project env vars from .archon/config.yaml env: section.
   * The project's stored variables are merged on top by executeWorkflow.
   * Undefined when no env vars are configured.
   */
  envVars?: Record<string, string>;
  /**
   * Merged container backend settings (repo `container` over global `container`,
   * per-field). Raw optional fields — defaults are applied where the container
   * config is consumed (CLI folder branch). Undefined when nothing is configured.
   */
  container?: ContainerConfig;
}

/**
 * Safe subset of MergedConfig suitable for sending to web clients.
 * Excludes filesystem paths and any other server-internal fields.
 */
export interface SafeConfig {
  botName: string;
  assistant: string | undefined;
  assistants: ProviderDefaultsMap;
  streaming: PlatformStreaming;
  concurrency: {
    maxConversations: number;
  };
  defaults: MergedConfig['defaults'];
  /** Configured small/medium/large tier presets (merged repo > global). */
  tiers?: RawTiersConfig;
  /**
   * Built-in tier presets for the current default provider (from
   * tier-defaults.json via buildAiProfile). Lets the editor show what an
   * unset tier resolves to without the web bundle importing @archon/workflows.
   */
  tierDefaults?: RawTiersConfig;
  /** Configured @custom model aliases (merged repo > global). Not secrets. */
  aliases?: RawAliasesConfig;
}

/**
 * One project's merged config as clients may see it. `envKeys` names the keys of
 * the project's `env:` block; its values can be secrets and are never included.
 */
export interface SafeProjectConfig {
  config: SafeConfig;
  envKeys: string[];
  /**
   * The base branch in effect for new worktrees and the setting that named it. Absent when
   * none is set, and for a folder project.
   */
  baseBranch?: SettingsBase;
}
