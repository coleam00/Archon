/** Why an item stopped, from the facts its stop recorded: the board card and Needs you say this. */
import type { StoppedEntry } from '../primitives/run';

type Stop = StoppedEntry['stop'];
type Refusal = Pick<NonNullable<Stop['refused']>[number], 'fileSetting'> & { reason: string };

/** Why a start was refused before launch: the missing file it names, else the recorded reason. */
export function refusalCause({ reason, fileSetting }: Refusal): string {
  return fileSetting === undefined
    ? reason.replaceAll('_', ' ')
    : `setting '${fileSetting.setting}' names ${fileSetting.path}, which is missing`;
}

/** `ended` says how the run that stopped the item ended, in the surface's own names. */
export function stopReason(
  stop: Pick<Stop, 'summary' | 'limit' | 'refused'>,
  ended: string
): string {
  const { limit, refused = [], summary } = stop;
  const causes = [
    ...(limit === undefined
      ? []
      : [
          `the start of ${limit.workflow} was refused at start limit '${limit.name}' (${String(limit.used)} of ${String(limit.starts + limit.granted)} starts used)`,
        ]),
    ...refused.map(start => `the start of ${start.workflow} was refused (${refusalCause(start)})`),
  ];
  const what =
    causes.length === 0 ? `${ended} and nothing followed` : `${ended}, but ${causes.join(' and ')}`;
  return summary === null ? what : `${what}: ${summary}`;
}
