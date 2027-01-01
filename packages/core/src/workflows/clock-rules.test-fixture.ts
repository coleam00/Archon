/** A clock or attention rule's trigger file as an operator places it, for the tests that read or start one. */
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { ClockTrigger } from '@archon/workflows/schemas/clock-trigger';

/** Every day at 08:00 in Stockholm, telling the run which time it is for. */
export const DAILY_AT_EIGHT: ClockTrigger = {
  at: '08:00',
  days: 'daily',
  timeZone: 'Europe/Stockholm',
  input: 'scheduled_for',
};

export interface ClockFileOptions {
  runAsUserId: string;
  /** What the file name, its binding and its source are called. */
  name?: string;
  sourceInstanceId?: string;
  hostId?: string;
  cwd?: string;
  clock?: unknown;
  /** Makes it an attention rule, in place of `clock`. */
  attention?: unknown;
}

/** The text of a clock rule's trigger file. */
export function clockFileText({
  runAsUserId,
  name = 'report',
  sourceInstanceId = name,
  hostId = 'clock-host',
  cwd = '/conformance',
  attention,
  clock = attention === undefined ? DAILY_AT_EIGHT : undefined,
}: ClockFileOptions): string {
  return JSON.stringify({
    version: 1,
    sourceInstanceId,
    binding: {
      bindingId: name,
      bindingRevision: null,
      hostId,
      runAsUserId,
      resource: name,
      overlap: 'queue',
      launch: { cwd, workflowName: 'weekly', inputs: {}, isolation: { kind: 'in-place' } },
    },
    clock,
    attention,
  });
}

/** Write it into `home`'s triggers directory; returns the file. */
export async function placeClockFile(home: string, options: ClockFileOptions): Promise<string> {
  const directory = join(home, 'triggers');
  await mkdir(directory, { recursive: true });
  const file = join(directory, `${options.name ?? 'report'}.json`);
  await writeFile(file, clockFileText(options));
  return file;
}

const DAY_MS = 24 * 60 * 60_000;

/**
 * A moment `days` days from now, `minutes` past 08:00 in Stockholm: a file's change time cannot be
 * set, so a test places a real file and asks about a later time.
 */
export function minutesPastEight(days: number, minutes: number): Date {
  const date = new Date(Date.now() + days * DAY_MS).toLocaleDateString('sv-SE', {
    timeZone: 'Europe/Stockholm',
  });
  // 08:00 there is 06:00 or 07:00 UTC, whichever reads as 08 on that day.
  const at = [6, 7]
    .map(hour => new Date(`${date}T0${String(hour)}:00:00Z`))
    .find(
      time =>
        time.toLocaleTimeString('sv-SE', { timeZone: 'Europe/Stockholm', hour: '2-digit' }) === '08'
    );
  if (at === undefined) throw new Error(`No 08:00 in Stockholm on ${date}`);
  return new Date(at.getTime() + minutes * 60_000);
}
