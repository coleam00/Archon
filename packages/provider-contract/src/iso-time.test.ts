import { expect, test } from 'bun:test';
import { providerFailureSchema } from './failure';
import { isoTime } from './iso-time';

test('a time is valid with or without seconds, and needs a zone', () => {
  const offset = isoTime({ offset: true });
  const utc = isoTime();
  for (const time of ['2026-11-01T09:00Z', '2026-11-01T09:00:30Z', '2028-02-29T09:00:30.123Z']) {
    expect(offset.safeParse(time).success).toBe(true);
    expect(utc.safeParse(time).success).toBe(true);
  }
  expect(offset.safeParse('2026-11-01T09:00+02:00').success).toBe(true);
  expect(utc.safeParse('2026-11-01T09:00+02:00').success).toBe(false);
  for (const time of ['2026-11-01', '2026-11-01T09:00', '2026-02-29T09:00Z', '2026-11-01T24:00Z'])
    expect(offset.safeParse(time).success).toBe(false);
});

test("a provider's reset time may leave out its seconds", () => {
  const resetAt = '2026-11-01T09:00Z';
  expect(
    providerFailureSchema.parse({ class: 'quota_exhausted', resetAt, evidence: 'limit' }).resetAt
  ).toBe(resetAt);
});
