import { z } from 'zod';

export const CHAT_PLUGIN_PROTOCOL = 'archon-chat/1';
export const identityPlatformSchema = z
  .string()
  .min(1)
  .max(32)
  .regex(/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/);
/**
 * Identity platforms the host already owns, mapped to their owner for collision
 * messages. A chat plugin cannot claim one. Each owning package proves its
 * platform type, or the surface name it records under, is listed here.
 */
export const RESERVED_CHAT_PLATFORMS: ReadonlyMap<string, string> = new Map([
  ['web', 'host Web adapter'],
  ['cli', 'host CLI adapter'],
  ['api', 'host API surface'],
  ['github', 'bundled GitHub forge adapter'],
  ['engine', 'records the engine makes by itself'],
]);

const envVarSchema = z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/);

export const chatPluginDescriptorSchema = z.object({
  protocol: z.literal(CHAT_PLUGIN_PROTOCOL),
  id: identityPlatformSchema,
  displayName: z.string().min(1),
  version: z.string().min(1),
  capabilities: z.object({
    attentionNotices: z.literal(true).optional(),
    canDetachProject: z.literal(true).optional(),
    /** Names the files of a message, and reads them when the host asks. */
    files: z.literal(true).optional(),
    resultFooter: z.literal(true).optional(),
    runEvents: z.literal(true).optional(),
    /** Takes the `stalled` attention notice; needs `attentionNotices`. */
    stallNotices: z.literal(true).optional(),
  }),
  policy: z.object({
    workspaceRetention: z.enum(['age-based', 'retain']),
    streaming: z
      .object({
        defaultMode: z.enum(['stream', 'batch']),
        envVar: envVarSchema,
      })
      .optional(),
  }),
  allowlist: z.object({ envVar: envVarSchema }).optional(),
});
export type ChatPluginDescriptor = z.infer<typeof chatPluginDescriptorSchema>;

export const chatActorSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('user'), userId: z.string().min(1) }),
  z.object({ kind: z.literal('unidentified') }),
]);
export type ChatActor = z.infer<typeof chatActorSchema>;
