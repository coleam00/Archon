/** The config entry that runs a plugin from a command, shared by every plugin kind that has one. */
import { z } from 'zod';
import { validateCommand } from './plugin-process';

/** The same command-path rule, and message, the spawn path applies. It does not check that the file exists. */
export const pluginCommandPathSchema = z.string().superRefine((command, ctx) => {
  const invalid = validateCommand(command);
  if (invalid) ctx.addIssue({ code: 'custom', message: invalid });
});

/**
 * The name every plugin kind installs under, as a regex source without anchors. A plugin's
 * `archon-<kind>-<name>` executable is built from it.
 */
export const PLUGIN_NAME_PATTERN = '[a-z0-9]+(?:-[a-z0-9]+)*';
export const pluginNameSchema = z
  .string()
  .regex(new RegExp(`^${PLUGIN_NAME_PATTERN}$`), 'lowercase words joined by "-"');

/** Each kind adds `plugin` (a `pluginNameSchema` name) and only the other fields it needs. */
export const pluginCommandSchema = z.object({
  command: pluginCommandPathSchema,
  args: z.array(z.string()).default([]),
});
