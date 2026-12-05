/**
 * Claude provider config: the schema owns the shape, and the defaults type is
 * derived from it.
 */
import { DEFAULT_SETTING_SOURCES, SETTING_SOURCES } from '@archon/paths/skills';
import { type ProviderConfigScope } from '@archon/provider-contract';
import { z } from 'zod';
import { configStringSchema, parseConfigSchema } from '../shared/run-config';
import { gatewayConfigSchemas } from '../shared/gateway';

const portableFields = {
  model: configStringSchema.optional(),
};
const localFields = {
  /** Claude Code settingSources — controls which sources the SDK loads:
   *  CLAUDE.md, skills, commands, agents, and hooks. Both project-level
   *  (`<cwd>/.claude/`) and user-level (`~/.claude/`) are loaded by default.
   *  Set explicitly to `['project']` to scope a workflow to project-only
   *  resources (e.g. CI, shared environments).
   *  @default ['project', 'user']
   */
  settingSources: z
    .array(z.enum(SETTING_SOURCES, { error: "expected 'project' or 'user'" }))
    .optional(),
  /** Absolute path to the Claude Code SDK's `cli.js`. Required in compiled
   *  Archon builds when `CLAUDE_BIN_PATH` is not set; optional in dev mode
   *  (SDK resolves from node_modules). */
  claudeBinaryPath: configStringSchema.optional(),
};
export const configSchemas = gatewayConfigSchemas(portableFields, localFields, 'anthropic-gateway');

export type ClaudeProviderDefaults = z.output<typeof configSchemas.install>;

/**
 * Invalid native defaults are pruned; gateway routes are strict so a bad route
 * cannot silently become native authentication. Invalid setting-source entries
 * are pruned individually, narrowing rather than widening the configured scope.
 */
export function parseClaudeConfig(raw: Record<string, unknown>): ClaudeProviderDefaults {
  return configSchemas.runtime(raw, 'claude');
}

export function parseClaudeConfigStrict(
  raw: Record<string, unknown>,
  scope: ProviderConfigScope = 'install'
): ClaudeProviderDefaults {
  return parseConfigSchema(configSchemas[scope], raw);
}

/** The Claude setting sources a run loads: the node's own, then the provider config's. */
export function resolveSettingSources(
  nodeSettingSources: readonly (typeof SETTING_SOURCES)[number][] | undefined,
  config: ClaudeProviderDefaults
): readonly (typeof SETTING_SOURCES)[number][] {
  return nodeSettingSources ?? config.settingSources ?? DEFAULT_SETTING_SOURCES;
}
