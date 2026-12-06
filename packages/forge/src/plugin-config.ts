import { validateCommand } from '@archon/paths/plugin-process';
import { z } from 'zod';

// The same command-path rule, and message, the spawn path applies. It does not check that the file exists.
const commandSchema = z.string().superRefine((command, ctx) => {
  const invalid = validateCommand(command);
  if (invalid) ctx.addIssue({ code: 'custom', message: invalid });
});

export const forgePluginCommandSchema = z.object({
  plugin: z.string().regex(/^[a-z0-9-]+$/),
  command: commandSchema,
  args: z.array(z.string()).default([]),
  token_env: z.string().min(1).optional(),
});
export type ForgePluginCommand = z.infer<typeof forgePluginCommandSchema>;

export const forgeHostPluginSchema = z.union([
  z.string().regex(/^[a-z0-9-]+$/),
  z
    .object({
      plugin: z.string().regex(/^[a-z0-9-]+$/),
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

export const forgePluginConfigSchema = z.object({
  plugins: z.array(forgePluginCommandSchema).default([]),
  hosts: z.record(z.string().min(1), forgeHostPluginSchema).default({}),
  pluginDirs: z.array(z.string().min(1)).default([]),
  scanPath: z.boolean().default(true),
});
export type ForgePluginConfig = z.input<typeof forgePluginConfigSchema>;

export function normalizeHost(host: string): string {
  return host.trim().toLowerCase();
}
