/**
 * What an install has before `archon pack bindings --apply`: the pack's files in each set, the
 * timer jobs that fire them, and so how each of the pack's bindings stands on it. Files from
 * before the repository was renamed are found here (`pack-apply-former`).
 */
import { getHomeBindingsPath } from '@archon/paths/archon-paths';
import { installedTimers, type TimerJob } from '../triggers/installed-timers';
import type { NativeScheduleOptions } from '../triggers/native-schedule';
import { editableFiles } from './event-registration';
import type { ApplyRequest } from './pack-apply';
import { readEvents } from './pack-apply-events';
import { type FormerFiles, readFormer } from './pack-apply-former';
import {
  type ApplyScope,
  ownedBy,
  ownName,
  type PackFile,
  provenanceOf,
  readPackFile,
  readPackFiles,
  type RegisteredFile,
  withEdits,
} from './pack-apply-plan';
import { standingOf } from './pack-apply-standing';

export interface TimerJobs {
  owned: (TimerJob & { binding: string })[];
  fired: Set<string>;
  /** The files the owned jobs fire. */
  files: RegisteredFile[];
}

/** Every installed timer job of this home, read as `trigger check` reads it, with its file. */
async function readTimerJobs(
  schedules: NativeScheduleOptions
): Promise<(TimerJob & { file: PackFile | undefined })[]> {
  const jobs: (TimerJob & { file: PackFile | undefined })[] = [];
  // `trigger check` reports an unreadable job; what it fires cannot be told here.
  for (const { job, configPath } of await installedTimers(schedules))
    if (configPath !== null) jobs.push({ job, configPath, file: await readPackFile(configPath) });
  return jobs;
}

/**
 * The config files the timer jobs fire, and the jobs of this pack and repository with the binding
 * id their file's provenance names.
 */
function ownedTimerJobs(
  jobs: Awaited<ReturnType<typeof readTimerJobs>>,
  renamed: FormerFiles['renamed'],
  scope: ApplyScope
): TimerJobs {
  const owned = jobs.flatMap(({ job, configPath, file: read }) => {
    const file = read && renamed(read);
    return file?.pack !== undefined && ownedBy(file, scope)
      ? [{ job, configPath, binding: file.pack.binding, file }]
      : [];
  });
  return {
    owned: owned.map(({ file: _file, ...job }) => job),
    fired: new Set(jobs.map(({ configPath }) => configPath)),
    files: withEdits(owned.map(({ file }) => file)),
  };
}

/** What the install has before the apply, and so how each of the pack's bindings stands on it. */
export async function readInstalled(
  request: ApplyRequest,
  triggersDirectory: string,
  schedules: NativeScheduleOptions
) {
  const { scope, outDir } = request;
  const outFiles = await readPackFiles(outDir);
  const triggerFiles = await readPackFiles(triggersDirectory);
  const files = await editableFiles();
  const timerJobs = await readTimerJobs(schedules);
  const { elsewhere, renamed, notes } = await readFormer(request, [
    ...outFiles,
    ...triggerFiles,
    ...files.bindings.map(({ value }) => ({ value, pack: provenanceOf(value) })),
    ...timerJobs.flatMap(({ file }) => file ?? []),
  ]);
  const outBefore = withEdits([
    ...outFiles.map(file => renamed(file)),
    ...elsewhere.map(file => renamed(file)).filter(({ former }) => former !== undefined),
  ]);
  const copies = outBefore.filter(file => ownedBy(file, scope));
  const byOwnName = new Map(copies.map(file => [ownName(file), file]));
  const triggersBefore = withEdits(
    triggerFiles.map(file => renamed(file)),
    file => byOwnName.get(ownName(file))
  );
  const jobs = ownedTimerJobs(timerJobs, renamed, scope);
  const eventsRequest = { ...request, files, copies, renamed };
  const eventsRead = readEvents(eventsRequest);
  const choicesUnknown =
    copies.length === 0 &&
    [...triggersBefore, ...eventsRead.held].some(({ former }) => former !== undefined);
  const standing = standingOf({
    copies,
    events: new Set(eventsRead.siblings.map(({ name }) => name)),
    triggers: new Set(triggersBefore.map(({ name }) => name)),
    timers: jobs,
    choicesUnknown,
  });
  if (choicesUnknown)
    notes.push(
      `No copy of the old files is in ${outDir} or under ${getHomeBindingsPath()}, so which rules you turned off is not known. Those that do not run now are left out. If the old files are in another folder, pass it as --out.`
    );
  return { outBefore, copies, triggersBefore, jobs, eventsRequest, eventsRead, standing, notes };
}
