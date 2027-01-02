/**
 * What is said about a sub-run whose process ran on another host, for every surface that says
 * it: the attention entry, the console's card of it, and the views of the parent that waits
 * (`workflow get`, `workflow status`, `workflow resume`). Commands are spelled for the CLI,
 * because each names the machine to run it on.
 */
import { formatAge } from '@archon/paths/duration';
import { childBlockLines } from './attention-text';
import { CLI_WORKFLOW_SURFACE, spellRunCommand } from './deps';
import type { ElsewhereFacts, OwnerElsewhere, UnfinishedSubRun } from './owner-observation';

const at = (time: Date): string => `${formatAge(time)} ago (${time.toISOString()})`;

/** Where the process of a run is, when it was last there, and that nothing here can check it. */
function processLine({ owner, lastSeenAt, lastActivityAt, quiet }: OwnerElsewhere): string {
  const process = `host ${owner.host} (pid ${String(owner.pid)}), which this machine cannot check`;
  const activity =
    lastActivityAt === null ? 'no activity recorded' : `last activity ${at(lastActivityAt)}`;
  return `${quiet ? 'still marked running, but its process ran on' : 'runs on'} ${process}; last seen ${at(lastSeenAt)}, ${activity}`;
}

/** What to do about a quiet sub-run, each command with the machine it is for. */
function moveLines(host: string, runId: string, parentRunId: string): string[] {
  const command = (verb: 'resume' | 'abandon', id: string): string =>
    spellRunCommand(CLI_WORKFLOW_SURFACE, verb, id);
  return [
    `on ${host}: ${command('resume', runId)} (refused there while the process lives; run ${parentRunId} goes on once this sub-run has ended)`,
    `only if ${host} is gone for good, on this machine: ${command('abandon', runId)}, then ${command('resume', parentRunId)}, which reads the sub-run as cancelled`,
  ];
}

/** What an `owner_elsewhere` item says under its heading line. */
export function ownerElsewhereLines(facts: ElsewhereFacts): string[] {
  const { run, owner, lastSeenAt, lastActivityAt } = facts;
  return [
    processLine({
      owner,
      lastSeenAt: new Date(lastSeenAt),
      lastActivityAt: lastActivityAt === null ? null : new Date(lastActivityAt),
      quiet: true,
    }),
    `run ${run.parentRunId} waits for it`,
    ...moveLines(owner.host, run.id, run.parentRunId),
  ];
}

/** What `workflow wait` on run `watchedId` ends with when it stands for such a sub-run. */
export function waitedElsewhereText(watchedId: string | null, facts: ElsewhereFacts): string {
  return waitedRunText(watchedId, facts.run.id, ownerElsewhereLines(facts));
}

/** What is said of run `runId`, under a head that names it: run `watchedId` itself or its sub-run. */
export function waitedRunText(
  watchedId: string | null,
  runId: string,
  lines: readonly string[]
): string {
  return [
    runId === watchedId ? `Run ${runId}:` : `Run ${String(watchedId)} waits for sub-run ${runId}:`,
    ...lines.map(line => `  ${line}`),
  ].join('\n');
}

/** One sub-run as a view of its parent names it, with what to do when its process is quiet. */
function subRunLines({ run, parentRunId, elsewhere }: UnfinishedSubRun): string[] {
  const head = `${run.id}  ${run.workflow_name}  ${run.status}`;
  if (elsewhere === null) return [head];
  return [
    head,
    `  ${processLine(elsewhere)}`,
    ...(elsewhere.quiet
      ? moveLines(elsewhere.owner.host, run.id, parentRunId).map(line => `  ${line}`)
      : []),
  ];
}

/**
 * The sub-runs a resumed parent finds unfinished on another host, which the resume starts no
 * second time: the parent waits for them. Empty when there are none.
 */
export function resumedOverElsewhereLines(subRuns: readonly UnfinishedSubRun[]): string[] {
  const elsewhere = subRuns.filter(subRun => subRun.elsewhere !== null);
  return elsewhere.length === 0
    ? []
    : [
        'It does not start these sub-runs again, because their process ran on another host. It waits for each to end:',
        ...elsewhere.flatMap(subRunLines).map(line => `  ${line}`),
      ];
}

/**
 * `workflow get` lists every unfinished sub-run. `workflow status` already shows them, so it
 * repeats the list only when a quiet process on another host may need someone to act.
 */
export function blockedParentLines(
  block: Parameters<typeof childBlockLines>[0],
  subRuns: readonly UnfinishedSubRun[],
  list: 'always' | 'when_quiet' = 'always'
): string[] {
  const isQuiet = subRuns.some(subRun => subRun.elsewhere?.quiet === true);
  if (list === 'when_quiet' && !isQuiet) return childBlockLines(block);
  return [
    ...(isQuiet
      ? [
          `Waiting on sub-runs at '${block.nodeId}'. One or more ran on another host and were not seen for a while, so this run may wait until someone acts:`,
        ]
      : childBlockLines(block)),
    ...subRuns.flatMap(subRunLines).map(line => `  ${line}`),
  ];
}
