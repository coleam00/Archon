/** Why an item stopped and what moves it on, from the facts its stop recorded. */
import type { StoppedEntry } from '../primitives/run';

type Stop = StoppedEntry['stop'];
type Refusal = Pick<NonNullable<Stop['refused']>[number], 'fileSetting' | 'binding'> & {
  reason: string;
};

/**
 * Why a start was refused before launch: why its binding cannot start, the file it cannot use,
 * else the recorded reason.
 */
export function refusalCause({ reason, fileSetting, binding }: Refusal): string {
  if (binding !== undefined) return `${binding.file}: ${binding.reason}`;
  return fileSetting === undefined
    ? reason.replaceAll('_', ' ')
    : `setting '${fileSetting.setting}' names ${fileSetting.path}, which does not exist or is not a file`;
}

/** `ended` says how the run that stopped the item ended, in the surface's own names. */
export function stopReason(
  stop: Pick<Stop, 'summary' | 'limit' | 'refused' | 'handOffIncomplete'>,
  ended: string
): string {
  const { limit, refused = [], handOffIncomplete = [], summary } = stop;
  const causes = [
    ...(limit === undefined
      ? []
      : [
          `the start of ${limit.workflow} was refused at start limit '${limit.name}' (${String(limit.used)} of ${String(limit.starts + limit.granted)} starts used)`,
        ]),
    ...refused.map(start => `the start of ${start.workflow} was refused (${refusalCause(start)})`),
    // A start the run should have caused may be missing.
    ...handOffIncomplete.map(
      ({ file, reason }) => `its hand-off may be incomplete: ${file} does not read (${reason})`
    ),
  ];
  const what =
    causes.length === 0 ? `${ended} and nothing followed` : `${ended}, but ${causes.join(' and ')}`;
  return summary === null ? what : `${what}: ${summary}`;
}

/** One shell word, whatever the text holds: an item key or a path is copied into a terminal. */
const shellWord = (text: string): string => `'${text.replaceAll("'", `'\\''`)}'`;

export interface StopStep {
  does: string;
  command: string;
}

/**
 * The commands that move a stopped item on. None for a failed run whose outcome is unknown: only
 * a resume or an abandon closes that, and its page has both. A stop whose hand-off is incomplete
 * is moved on by the retry attention names on its `ref`, which hands the run's end on to the
 * fixed files, not by a stage started by hand.
 */
export function stopSteps({
  ref,
  stop,
  item,
}: Pick<StoppedEntry, 'ref' | 'stop' | 'item'>): StopStep[] {
  const { stoppedIn, checkout, limit, refused = [], handOffIncomplete = [], failed } = stop;
  if (failed !== undefined) {
    return failed.outcomeUnknown === undefined
      ? [
          {
            does: 'Start it again from its record',
            command: `archon workflow run --supersedes ${stoppedIn.runId}`,
          },
        ]
      : [];
  }
  // Several bindings of one receipt can be refused, and its inspect shows them all.
  const steps = [...new Set(refused.map(start => start.receiptId))].map(receiptId => ({
    does: `See why ${refused
      .filter(start => start.receiptId === receiptId)
      .map(start => `the start of ${start.workflow}`)
      .join(' and ')} was refused`,
    command: `archon trigger inspect ${receiptId}`,
  }));
  // A broken trigger file's own fix, for a binding that cannot start or a file that does not read.
  const fixes = [
    ...refused.flatMap(({ binding }) => (binding === undefined ? [] : [binding])),
    ...handOffIncomplete,
  ].map(({ file, fix }) => ({ does: `Fix ${file}`, command: fix }));
  steps.push(...fixes);
  if (handOffIncomplete.length > 0)
    steps.push({
      does: "Then hand the run's end on to them, once",
      command: `archon trigger retry --ref ${ref}`,
    });
  if (item === undefined) return steps;
  // Not a refused start's workflow: run by hand, it lacks the inputs its binding would pass.
  const workflow = limit === undefined ? '<workflow>' : shellWord(limit.workflow);
  const cwd = checkout === null ? '' : ` --cwd ${shellWord(checkout)}`;
  const nextStep = {
    does: `Run the next step on it${checkout === null ? ", from the item's project" : ''}`,
    command: `archon workflow run ${workflow} --item ${shellWord(item.key)}${cwd}`,
  };
  return [
    ...steps,
    ...(handOffIncomplete.length > 0 ? [] : [nextStep]),
    {
      does: `Or end the item, when nothing more will happen on it${checkout === null ? ", from the item's project" : ''}`,
      command: `archon workflow end --item ${shellWord(item.key)}${cwd} -- <reason>`,
    },
  ];
}
