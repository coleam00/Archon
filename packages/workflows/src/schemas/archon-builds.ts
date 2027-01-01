import { z } from 'zod';
import type { ArchonBuild } from '@archon/git/archon-build';
import { readEntries } from './read-entries';

/**
 * Every Archon that ran the run, in order. The store writes it in the update that makes the run
 * `running` (a pending claim or a resume), beside the execution owner, which keeps only the last
 * process, and in the one that fails a run nobody claimed (`unclaimedFailureMetadata`). It is a
 * report: nothing decides anything from it, and any version may continue a run. Absent on a run
 * that is pending or was cancelled before a claim, and on one that only older versions ran.
 */
export const ARCHON_BUILDS_METADATA_KEY = 'archon_builds';

export const archonBuildEntrySchema = z.object({
  version: z.string(),
  /** Short hash, as `archon version` prints it. Absent when that Archon could not name one. */
  commit: z.string().optional(),
  /** When this Archon took the run over, or failed it before a claim (ISO 8601). */
  at: z.string(),
  /**
   * `start` also names the Archon that failed a run before it began. `resume` on the first entry
   * means that the Archon that started the run is not recorded.
   */
  on: z.enum(['start', 'resume']),
});
export type ArchonBuildEntry = z.infer<typeof archonBuildEntrySchema>;

/** The recorded builds, oldest first; empty when none is recorded. */
export function readArchonBuilds(metadata: Record<string, unknown>): ArchonBuildEntry[] {
  return readEntries(metadata[ARCHON_BUILDS_METADATA_KEY], archonBuildEntrySchema);
}

/**
 * The metadata patch of a claim or a failure before one (`start`), or of a resume, by `build`.
 * A resume by the build that ran the run last adds nothing. Stored entries are kept as they
 * are, also those a newer Archon wrote that this one cannot read.
 */
export function archonBuildsPatch(
  metadata: Record<string, unknown>,
  { version, commit }: ArchonBuild,
  on: ArchonBuildEntry['on']
): { [ARCHON_BUILDS_METADATA_KEY]?: unknown[] } {
  const entry: ArchonBuildEntry = {
    version,
    ...(commit === undefined ? {} : { commit: commit.sha }),
    at: new Date().toISOString(),
    on,
  };
  if (on === 'start') return { [ARCHON_BUILDS_METADATA_KEY]: [entry] };
  const stored = metadata[ARCHON_BUILDS_METADATA_KEY];
  const builds: unknown[] = Array.isArray(stored) ? stored : [];
  const last = archonBuildEntrySchema.safeParse(builds.at(-1)).data;
  if (last?.version === entry.version && last.commit === entry.commit) return {};
  return { [ARCHON_BUILDS_METADATA_KEY]: [...builds, entry] };
}
