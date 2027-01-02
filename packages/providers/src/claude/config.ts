/**
 * Claude provider config: the schema owns the shape, and the defaults type is
 * derived from it.
 */
import { DEFAULT_SETTING_SOURCES, SETTING_SOURCES, type SettingSource } from '@archon/paths/skills';
import { snapshotConfigSchema, withConfigError } from '@archon/provider-contract';
import { z } from 'zod';
import { configStringSchema, parseConfigLenient } from '../shared/run-config';

const portableFields = {
  model: configStringSchema.optional(),
};
const localFields = {
  /** Claude Code settingSources — controls which sources the SDK loads:
   *  CLAUDE.md, skills, commands, agents, and hooks: project-level
   *  (`<cwd>/.claude/`), user-level (`~/.claude/`) and the person's own for this
   *  repository (`.claude/settings.local.json`, `CLAUDE.local.md`).
   *  Set explicitly to `['project']` to scope a workflow to project-only
   *  resources (e.g. CI, shared environments).
   *  @default every source
   */
  settingSources: z
    .array(
      withConfigError(
        `expected one of: ${SETTING_SOURCES.map(source => `'${source}'`).join(', ')}`,
        error => z.enum(SETTING_SOURCES, { error })
      )
    )
    .optional(),
  /** Absolute path to the Claude Code executable; `CLAUDE_BIN_PATH` wins over it. When
   *  neither is set, a compiled Archon searches for Claude Code and a source install uses
   *  the Claude Agent SDK's own binary. */
  claudeBinaryPath: configStringSchema.optional(),
};
const fields = { ...portableFields, ...localFields };
export const configSchemas = {
  install: z.strictObject(fields),
  run: z.strictObject(fields),
  snapshot: snapshotConfigSchema(portableFields, localFields),
};

export type ClaudeProviderDefaults = z.output<typeof configSchemas.install>;

/**
 * Parse raw assistantConfig into typed Claude defaults. Invalid values are
 * dropped rather than thrown; an invalid `settingSources` entry drops only that
 * entry, so a typo narrows the sources instead of widening them to the default.
 */
export function parseClaudeConfig(raw: Record<string, unknown>): ClaudeProviderDefaults {
  return parseConfigLenient(configSchemas.install, raw, 'claude');
}

/** The Claude setting sources a run loads: the node's own, then the provider config's. */
export function resolveSettingSources(
  nodeSettingSources: readonly SettingSource[] | undefined,
  config: ClaudeProviderDefaults
): readonly SettingSource[] {
  return nodeSettingSources ?? config.settingSources ?? DEFAULT_SETTING_SOURCES;
}
