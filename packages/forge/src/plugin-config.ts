import { maskRemoteCredentials } from '@archon/paths/git-remote';
import { validateCommand } from '@archon/paths/plugin-process';
import { z } from 'zod';
import { forgePluginNameSchema } from './operations';

// The same command-path rule, and message, the spawn path applies. It does not check that the file exists.
const commandSchema = z.string().superRefine((command, ctx) => {
  const invalid = validateCommand(command);
  if (invalid) ctx.addIssue({ code: 'custom', message: invalid });
});

export const forgePluginCommandSchema = z.object({
  plugin: forgePluginNameSchema,
  command: commandSchema,
  args: z.array(z.string()).default([]),
  token_env: z.string().min(1).optional(),
});
export type ForgePluginCommand = z.infer<typeof forgePluginCommandSchema>;

export const forgeHostPluginSchema = z.union([
  forgePluginNameSchema,
  z
    .object({
      plugin: forgePluginNameSchema,
      command: commandSchema.optional(),
      args: z.array(z.string()).default([]),
      token_env: z.string().min(1).optional(),
    })
    .refine(value => value.command !== undefined || value.args.length === 0, {
      message: 'host plugin args require an explicit command',
      path: ['args'],
    }),
]);
export type ForgeHostPlugin = z.infer<typeof forgeHostPluginSchema>;

// A remote is matched by its `host[:port]`, which never holds a slash, so a key with one
// would be accepted and then serve no repository.
const hostKeySchema = z
  .string()
  .min(1)
  .refine(key => !key.includes('/'), {
    message:
      'the key must be the host with an optional port, such as git.example.com or git.example.com:8443; a URL or a path is not supported',
  });

export const forgePluginConfigSchema = z.object({
  plugins: z.array(forgePluginCommandSchema).default([]),
  hosts: z.record(hostKeySchema, forgeHostPluginSchema).default({}),
  pluginDirs: z.array(z.string().min(1)).default([]),
  scanPath: z.boolean().default(true),
});
export type ForgePluginConfig = z.input<typeof forgePluginConfigSchema>;

/**
 * A forge config does not match `forgePluginConfigSchema`. The message names the file, when the
 * config came from one, and each refused key path with what was expected, never the value.
 */
export class ForgeConfigError extends Error {
  constructor(configPath: string | undefined, issues: readonly z.core.$ZodIssue[]) {
    const detail = leafIssues(issues)
      .map(issue => `${['forge', ...issue.path.map(shownKey)].join('.')}: ${issue.message}`)
      .join('; ');
    super(
      `Invalid forge config${configPath === undefined ? '' : ` in '${configPath}'`}: ${detail}`
    );
    this.name = 'ForgeConfigError';
  }
}

/**
 * A clone URL pasted as a host key can carry a token, which no message may repeat. A key
 * is never a local path, so one without a scheme is masked as the address it stands for.
 */
function shownKey(key: PropertyKey): string {
  const text = String(key).trim();
  const scheme = text.includes('://') ? '' : 'https://';
  return maskRemoteCredentials(scheme + text).slice(scheme.length);
}

/**
 * A refused host key resolved to the reason it was refused, and a union failure to the
 * alternative that applies to the value, so a wrong field inside a host's plugin map is named
 * by its own path, not by the host. An alternative whose only issue is a wrong type at its root
 * does not apply; when none or several apply, the one with the fewest issues is reported.
 */
function leafIssues(issues: readonly z.core.$ZodIssue[]): z.core.$ZodIssue[] {
  return issues.flatMap(issue => {
    if (issue.code === 'invalid_key')
      return issue.issues.map(nested => ({ ...nested, path: issue.path }));
    if (issue.code !== 'invalid_union' || issue.errors.length === 0) return [issue];
    const applicable = issue.errors.filter(
      branch => !branch.every(nested => nested.path.length === 0 && nested.code === 'invalid_type')
    );
    const candidates = applicable.length > 0 ? applicable : issue.errors;
    const chosen = candidates.reduce((best, branch) =>
      branch.length < best.length ? branch : best
    );
    return leafIssues(chosen).map(nested => ({ ...nested, path: [...issue.path, ...nested.path] }));
  });
}

/** The config with its defaults, or a `ForgeConfigError`. `configPath` is the file it came from. */
export function parseForgePluginConfig(
  config: unknown,
  configPath?: string
): z.output<typeof forgePluginConfigSchema> {
  const parsed = forgePluginConfigSchema.safeParse(config);
  if (!parsed.success) throw new ForgeConfigError(configPath, parsed.error.issues);
  return parsed.data;
}

export function normalizeHost(host: string): string {
  return host.trim().toLowerCase();
}
