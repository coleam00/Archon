import { z } from 'zod';

/** The GitHub commit an installed pack came from, as its receipt recorded it. */
export const installedPluginRecordSchema = z.object({
  /** `InstalledPack.key`: the pack's directory in a capture. */
  key: z.string(),
  /** `owner/repo[/path]` */
  id: z.string(),
  commit: z.string(),
  tag: z.string().optional(),
});

export type InstalledPluginRecord = z.infer<typeof installedPluginRecordSchema>;

/**
 * A pack that was installed from a folder. The folder's path is left out: runs of the same bytes
 * share one stored capture, so a path in it could be another run's.
 */
export const installedFolderPackRecordSchema = z.object({
  /** `InstalledPack.key`: the pack's directory in a capture. */
  key: z.string(),
  /** `<owner>/<name>` */
  id: z.string(),
  /** The Git tree id of the installed files. Not a commit. */
  digest: z.string(),
});

export type InstalledFolderPackRecord = z.infer<typeof installedFolderPackRecordSchema>;

/** The record of an installed pack, whichever way it was installed. */
export const installedPackRecordSchema = z.union([
  installedPluginRecordSchema,
  installedFolderPackRecordSchema,
]);

export type InstalledPackRecord = z.infer<typeof installedPackRecordSchema>;
