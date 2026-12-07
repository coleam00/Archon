import { validateCommand } from '@archon/paths/plugin-process';
import { z } from 'zod';
import { forgePluginNameSchema } from './operations';
import { remoteWithoutCredentials } from './remote-url';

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
const hostsSchema = z.record(z.string().min(1), forgeHostPluginSchema).superRefine((hosts, ctx) => {
  for (const key of Object.keys(hosts).filter(host => host.includes('/')))
    ctx.addIssue({
      code: 'custom',
      path: [remoteWithoutCredentials(key)],
      message:
        'the key must be the host with an optional port, such as git.example.com or git.example.com:8443; a URL or a path is not supported',
    });
});

export const forgePluginConfigSchema = z.object({
  plugins: z.array(forgePluginCommandSchema).default([]),
  hosts: hostsSchema.default({}),
  pluginDirs: z.array(z.string().min(1)).default([]),
  scanPath: z.boolean().default(true),
});
export type ForgePluginConfig = z.input<typeof forgePluginConfigSchema>;

export function normalizeHost(host: string): string {
  return host.trim().toLowerCase();
}
