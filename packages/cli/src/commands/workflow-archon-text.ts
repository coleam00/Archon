import { readInstalledPack, runPackKey } from '@archon/workflows/run-pack';
import { readArchonBuilds, type ArchonBuildEntry } from '@archon/workflows/schemas/archon-builds';
import { readRunDispatchMetadata } from '@archon/workflows/schemas/run-metadata';
import type { WorkflowRun } from '@archon/workflows/schemas/workflow-run';

const NOT_RECORDED = 'not recorded';

/** Which Archon ran the run, from start to end, and which installed pack its workflow is from. */
export function archonLines(run: Pick<WorkflowRun, 'metadata' | 'status'>): string[] {
  const builds = readArchonBuilds(run.metadata);
  return [
    // Nothing has run a pending run yet.
    ...(builds.length === 0 && run.status === 'pending' ? [] : [`  Archon: ${buildsText(builds)}`]),
    ...installedPackLines(run, builds),
  ];
}

function buildsText(builds: readonly ArchonBuildEntry[]): string {
  const startRecorded = builds[0]?.on === 'start';
  return [
    ...(startRecorded ? [] : [NOT_RECORDED]),
    ...builds.map(({ version, commit, on }) => {
      const name = commit === undefined ? version : `${version} (${commit})`;
      return on === 'resume' ? `resumed on ${name}` : name;
    }),
  ].join(', ');
}

function installedPackLines(
  run: Pick<WorkflowRun, 'metadata'>,
  builds: readonly ArchonBuildEntry[]
): string[] {
  const pack = readInstalledPack(run);
  if (pack !== undefined) {
    const revision =
      'digest' in pack
        ? `folder digest ${pack.digest}`
        : `${pack.commit}${pack.tag === undefined ? '' : `, tag ${pack.tag}`}`;
    return [`  Installed pack: ${pack.id} at ${revision}`];
  }
  // A run that an older Archon started may have been one of an installed pack. Its dispatch
  // record rules that out when it names another source.
  if (builds[0]?.on === 'start' || runPackKey(run) === null) return [];
  const source = readRunDispatchMetadata(run.metadata)?.source;
  return source === undefined || source === 'installed'
    ? [`  Installed pack: ${NOT_RECORDED}`]
    : [];
}
