/// <reference lib="esnext.temporal" />
/**
 * Which instants a trigger file's `clock` names: the last one at or before a moment, and the
 * next one after it. Everything that asks when a rule is due reads it here. Only strings and
 * plain values leave this file, never `Temporal` ones.
 */
import { CLOCK_WEEKDAYS, type ClockTrigger } from '@archon/workflows/schemas/clock-trigger';

/** One time a rule names. */
export interface ClockTime {
  /**
   * The delivery id of its start: the local time as the rule writes it, and the zone. A persisted
   * contract: changing it starts the last time of every rule again.
   */
  deliveryId: string;
  /** When it is due, in UTC. */
  instant: string;
  /** The same moment as the zone's clock shows it, with its offset. */
  scheduledFor: string;
}

/** Days to look each way: every rule names a day in any 31, and one more covers the zone's edges. */
const SCAN_DAYS = 33;

function namesDay(days: ClockTrigger['days'], date: Temporal.PlainDate): boolean {
  if (days === 'daily') return true;
  if (days === 'weekdays') return date.dayOfWeek <= 5;
  if (Array.isArray(days)) return days.some(day => CLOCK_WEEKDAYS[date.dayOfWeek - 1] === day);
  return date.day === (days.monthDay === 'last' ? date.daysInMonth : days.monthDay);
}

/**
 * When a local time happens. One that comes twice is its first time. One the clocks skip is the
 * moment they change, the first time that exists after it; Temporal's own `compatible` would
 * move it on by the length of the change instead.
 */
function momentOf(local: Temporal.PlainDateTime, timeZone: string): Temporal.ZonedDateTime {
  const moment = local.toZonedDateTime(timeZone, { disambiguation: 'earlier' });
  if (moment.toPlainDateTime().equals(local)) return moment;
  return moment.getTimeZoneTransition('next') ?? moment;
}

/**
 * The rule's last time at or before `now`, and its next one after it. Two local times at one
 * moment, which a clock change can make, are the later of the two.
 */
export function clockTimes(clock: ClockTrigger, now: Date): { last: ClockTime; next: ClockTime } {
  const { days, timeZone } = clock;
  const times = [clock.at].flat().sort();
  const today = Temporal.Instant.fromEpochMilliseconds(now.getTime())
    .toZonedDateTimeISO(timeZone)
    .toPlainDate();
  let last: ClockTime | undefined;
  let next: ClockTime | undefined;
  // In local order, which is also the order of the moments.
  for (let offset = -SCAN_DAYS; offset <= SCAN_DAYS; offset++) {
    const date = today.add({ days: offset });
    if (!namesDay(days, date)) continue;
    for (const at of times) {
      const moment = momentOf(date.toPlainDateTime(at), timeZone);
      const time: ClockTime = {
        deliveryId: `clock:${date.toString()}T${at}[${timeZone}]`,
        instant: new Date(moment.epochMilliseconds).toISOString(),
        scheduledFor: moment.toString({ timeZoneName: 'never', smallestUnit: 'second' }),
      };
      if (moment.epochMilliseconds <= now.getTime()) last = time;
      else if (next === undefined || next.instant === time.instant) next = time;
    }
  }
  if (last === undefined || next === undefined)
    throw new Error(`No time of ${JSON.stringify(clock)} within ${String(SCAN_DAYS)} days`);
  return { last, next };
}

/** A rule's next time after `now`, as the commands that register or change one print it. */
export function nextClockTime(clock: ClockTrigger, now: Date): { next: string; timeZone: string } {
  return { next: clockTimes(clock, now).next.scheduledFor, timeZone: clock.timeZone };
}
