/**
 * What is said about a sub-run whose process ran on another host, for every surface that says
 * it: the attention entry, the console's card of it, and the views of the parent that waits
 * (`workflow get`, `workflow resume`). Commands are spelled for the CLI, because each names the
 * machine to run it on.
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
  const { id } = facts.run;
  return [
    id === watchedId ? `Run ${id}:` : `Run ${String(watchedId)} waits for sub-run ${id}:`,
    ...ownerElsewhereLines(facts).map(line => `  ${line}`),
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
 * What `workflow get` and `workflow status` say of a run blocked on sub-runs (`block`): the text
 * every surface has for it, then each unfinished sub-run. When all sub-runs have ended and the
 * parent's own owner is gone (`ownerLost`), or while a sub-run's process is quiet on another
 * host, nobody can say that the run goes on by itself, so that text gives way.
 */
export function blockedParentLines(
  block: Parameters<typeof childBlockLines>[0],
  subRuns: readonly UnfinishedSubRun[],
  ownerLost?: { runId: string }
): string[] {
  if (ownerLost !== undefined) {
    const resume = spellRunCommand(CLI_WORKFLOW_SURFACE, 'resume', ownerLost.runId);
    const abandon = spellRunCommand(CLI_WORKFLOW_SURFACE, 'abandon', ownerLost.runId);
    return [
      `Paused at '${block.nodeId}', but its sub-runs have ended and its owner is gone.`,
      `Continue it: ${resume}, or end it: ${abandon}`,
    ];
  }
  const isQuiet = subRuns.some(subRun => subRun.elsewhere?.quiet === true);
  return [
    ...(isQuiet
      ? [
          `Waiting on sub-runs at '${block.nodeId}'. One or more ran on another host and were not seen for a while, so this run may wait until someone acts:`,
        ]
      : childBlockLines(block)),
    ...subRuns.flatMap(subRunLines).map(line => `  ${line}`),
  ];
}
