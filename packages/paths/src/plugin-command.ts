/** The config entry that runs a plugin from a command, shared by every plugin kind that has one. */
import { z } from 'zod';
import { validateCommand } from './plugin-process';

/** The same command-path rule, and message, the spawn path applies. It does not check that the file exists. */
export const pluginCommandPathSchema = z.string().superRefine((command, ctx) => {
  const invalid = validateCommand(command);
  if (invalid) ctx.addIssue({ code: 'custom', message: invalid });
});

/** Each kind replaces `plugin` with its own name rule and adds only the fields it needs. */
export const pluginCommandSchema = z.object({
  plugin: z.string().min(1),
  command: pluginCommandPathSchema,
  args: z.array(z.string()).default([]),
});
