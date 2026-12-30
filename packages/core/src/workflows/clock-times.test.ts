/** Which instants a clock rule names, by a test clock: ordinary days, both clock changes, month ends. */
import { expect, test } from 'bun:test';
import type { ClockTrigger } from '@archon/workflows/schemas/clock-trigger';
import { clockTimes } from './clock-times';

const stockholm = (rule: Pick<ClockTrigger, 'at' | 'days'>): ClockTrigger => ({
  ...rule,
  timeZone: 'Europe/Stockholm',
});

/** The times that come while a clock steps from `from` to `to` in `minutes`, as passes see them. */
function starts(clock: ClockTrigger, from: string, to: string, minutes = 5): string[] {
  const seen: string[] = [];
  const before = clockTimes(clock, new Date(from)).last.deliveryId;
  for (let now = Date.parse(from); now <= Date.parse(to); now += minutes * 60_000) {
    const { last, next } = clockTimes(clock, new Date(now));
    expect(Date.parse(last.instant)).toBeLessThanOrEqual(now);
    expect(Date.parse(next.instant)).toBeGreaterThan(now);
    const line = `${last.deliveryId} at ${last.scheduledFor}, seen ${new Date(now).toISOString()}`;
    if (last.deliveryId !== before && !seen.some(one => one.startsWith(last.deliveryId)))
      seen.push(line);
  }
  return seen;
}

test('names the last and the next time, with the local time as the delivery id', () => {
  const clock = stockholm({ at: ['13:30', '08:00'], days: 'weekdays' });
  // A Friday at noon; the next working time after 13:30 is Monday's.
  expect(clockTimes(clock, new Date('2026-12-18T11:00:00Z'))).toEqual({
    last: {
      deliveryId: 'clock:2026-12-18T08:00[Europe/Stockholm]',
      instant: '2026-12-18T07:00:00.000Z',
      scheduledFor: '2026-12-18T08:00:00+01:00',
    },
    next: {
      deliveryId: 'clock:2026-12-18T13:30[Europe/Stockholm]',
      instant: '2026-12-18T12:30:00.000Z',
      scheduledFor: '2026-12-18T13:30:00+01:00',
    },
  });
  // Due at the minute itself.
  const { last, next } = clockTimes(clock, new Date('2026-12-18T12:30:00Z'));
  expect([last.scheduledFor, next.scheduledFor]).toEqual([
    '2026-12-18T13:30:00+01:00',
    '2026-12-21T08:00:00+01:00',
  ]);
});

test('a time the clocks skip starts once, when they change', () => {
  const clock = stockholm({ at: '02:30', days: 'daily' });
  expect(starts(clock, '2026-03-28T12:00:00Z', '2026-03-30T12:00:00Z')).toEqual([
    'clock:2026-03-29T02:30[Europe/Stockholm] at 2026-03-29T03:00:00+02:00, seen 2026-03-29T01:00:00.000Z',
    'clock:2026-03-30T02:30[Europe/Stockholm] at 2026-03-30T02:30:00+02:00, seen 2026-03-30T00:30:00.000Z',
  ]);
  // A rule that also names 03:00 has two times at that moment, and starts the later one alone.
  expect(
    starts(
      stockholm({ at: ['02:30', '03:00'], days: 'daily' }),
      '2026-03-28T12:00:00Z',
      '2026-03-29T12:00:00Z'
    )
  ).toHaveLength(1);
});

test('a time that comes twice starts once, the first time', () => {
  const clock = stockholm({ at: '02:30', days: 'daily' });
  expect(starts(clock, '2026-10-24T12:00:00Z', '2026-10-26T12:00:00Z')).toEqual([
    'clock:2026-10-25T02:30[Europe/Stockholm] at 2026-10-25T02:30:00+02:00, seen 2026-10-25T00:30:00.000Z',
    'clock:2026-10-26T02:30[Europe/Stockholm] at 2026-10-26T02:30:00+01:00, seen 2026-10-26T01:30:00.000Z',
  ]);
});

test('names the days of a week list, a day of the month and its last day', () => {
  const next = (days: ClockTrigger['days'], now: string) =>
    clockTimes(stockholm({ at: '18:00', days }), new Date(now)).next.scheduledFor.slice(0, 10);
  // 2026-12-29 is a Tuesday.
  expect(next(['monday', 'thursday'], '2026-12-29T12:00:00Z')).toBe('2026-12-31');
  expect(next({ monthDay: 28 }, '2026-12-29T12:00:00Z')).toBe('2027-01-28');
  expect(next({ monthDay: 'last' }, '2027-01-31T20:00:00Z')).toBe('2027-02-28');
  expect(next({ monthDay: 'last' }, '2028-02-01T00:00:00Z')).toBe('2028-02-29');
  // The day is the zone's own: 23:30 UTC on Sunday is Monday in Stockholm.
  expect(next(['monday'], '2026-12-27T23:30:00Z')).toBe('2026-12-28');
});
