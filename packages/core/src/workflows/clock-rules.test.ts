/**
 * Which times a clock rule is owed and what its file's changes do to that, on the file store. The
 * same pass on the SQL stores is `db/clock-rules.conformance.ts`.
 */
import { afterEach, beforeEach, expect, test } from 'bun:test';
import { mkdtemp, rename, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { trackTempRoots } from '@archon/paths/test-utils';
import { startOwedClockTimes } from './clock-pass';
import { clockRules } from './clock-rules';
import { clockFileText, minutesPastEight, placeClockFile } from './clock-rules.test-fixture';
import { readEvents } from './events-read';
import { createFileWorkflowHost } from './file-host';
import { fireBinding } from './fire-binding';
import type { WorkflowHost } from './host-store';
import { readFireOnlyBindings, readOnBindings, readWatchedBindings } from './trigger-files';
import { watchedRules } from './watched-rules';

const track = trackTempRoots();
const saved = { ARCHON_HOME: process.env.ARCHON_HOME, DATABASE_URL: process.env.DATABASE_URL };
let home: string;
let triggers: string;
let host: WorkflowHost;
let runAsUserId: string;

beforeEach(async () => {
  home = track(await mkdtemp(join(tmpdir(), 'archon-clock-rules-')));
  triggers = join(home, 'triggers');
  process.env.ARCHON_HOME = home;
  process.env.DATABASE_URL = '';
  host = await createFileWorkflowHost(join(home, 'store'));
  const user = await host.records.users.findOrCreateUserByPlatformIdentity('cli', 'operator');
  if (!user) throw new Error('Expected a user');
  runAsUserId = user.id;
});
afterEach(() => {
  for (const [key, value] of Object.entries(saved))
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
});

const everyHost = () => true;
const passAt = async (now: Date) =>
  startOwedClockTimes(host, everyHost, (await readWatchedBindings(triggers)).clock, now);
const since = async () => (await readWatchedBindings(triggers)).clock[0]?.since.getTime() ?? 0;
/** Longer than any filesystem's change-time step, so a later change reads as later. */
const settle = () => Bun.sleep(50);

test('two passes at once, and one after a restart, start a time once', async () => {
  await placeClockFile(home, { runAsUserId });
  const now = minutesPastEight(2, 1);
  const passes = await Promise.all([passAt(now), passAt(now)]);
  expect(passes.flatMap(({ failures }) => failures)).toEqual([]);
  expect(passes.flatMap(({ started }) => started)).toHaveLength(1);
  host = await createFileWorkflowHost(join(home, 'store'));
  expect(await passAt(now)).toEqual({ started: [], failures: [] });
  expect(await host.deps.store.listStartReceipts(10)).toHaveLength(1);
});

test('a rule added or changed after a time starts nothing for it, however the file came', async () => {
  const today = new Date();
  const file = await placeClockFile(home, { runAsUserId });
  const added = await since();
  expect((await passAt(today)).started).toEqual([]);

  // Removed and added again, and changed and changed back: the content alone would not tell.
  await settle();
  await rm(file);
  await placeClockFile(home, { runAsUserId });
  const again = await since();
  expect(again).toBeGreaterThan(added);
  await settle();
  await placeClockFile(home, {
    runAsUserId,
    clock: { at: '09:00', days: 'daily', timeZone: 'UTC' },
  });
  await placeClockFile(home, { runAsUserId });
  const back = await since();
  expect(back).toBeGreaterThan(again);

  // Moved in with a modification time from long ago.
  const draft = join(home, 'draft');
  await writeFile(draft, clockFileText({ runAsUserId }));
  await utimes(draft, new Date(0), new Date(0));
  await settle();
  await rename(draft, file);
  expect(await since()).toBeGreaterThan(back);
  expect((await passAt(today)).started).toEqual([]);
});

test('a rule on a host the caller does not drain stays owed, and one that cannot fire stops no other', async () => {
  await placeClockFile(home, { runAsUserId: 'nobody', name: 'broken' });
  await placeClockFile(home, { runAsUserId, name: 'elsewhere', hostId: 'other' });
  await placeClockFile(home, { runAsUserId });
  const now = minutesPastEight(2, 1);
  const { tick: pass } = await watchedRules(host, hostId => hostId !== 'other', undefined);
  const first = await pass(now);
  expect(first.started.map(({ bindingId }) => bindingId)).toEqual(['report']);
  expect(first.news).toMatchObject([
    { file: join(triggers, 'broken.json'), error: expect.stringContaining('unknown run-as user') },
  ]);
  // A failure that stays is news once.
  const second = await pass(now);
  expect(second.failures).toEqual(first.failures);
  expect(second.news).toEqual([]);
  expect((await passAt(now)).started.map(({ bindingId }) => bindingId)).toEqual(['elsewhere']);
});

test('the event list names the start of the last time by its id', async () => {
  const file = await placeClockFile(home, { runAsUserId });
  const [rule] = await clockRules(
    host.deps.store,
    (await readWatchedBindings(triggers)).clock,
    new Date()
  );
  if (rule === undefined) throw new Error('Expected a rule');
  const { receiptId } = await fireBinding(host, {
    file,
    config: rule.file.config,
    eventInputs: undefined,
    clockTime: rule.last,
    caller: { kind: 'timer' },
  });
  const receipt = await host.deps.store.getStartReceipt(receiptId);
  const { projects } = await readEvents({
    bundled: {},
    codebases: host.records.codebases,
    store: host.deps.store,
    users: host.records.users,
  });
  const startId = receipt?.bindings[0]?.startId;
  expect(startId).toBeString();
  expect(projects.flatMap(({ clocks }) => clocks)).toMatchObject([
    { last: { standing: 'recorded', startId, receiptId } },
  ]);
});

test('a file with clock that does not read is reported by itself, and by no other reader', async () => {
  const clock = { at: '08:00', days: 'daily' };
  await placeClockFile(home, {
    runAsUserId,
    name: 'zone',
    clock: { ...clock, timeZone: '+01:00' },
  });
  await placeClockFile(home, { runAsUserId, name: 'time', clock: { ...clock, at: '8:00' } });
  await placeClockFile(home, { runAsUserId, name: 'relative', cwd: 'project' });
  await placeClockFile(home, { runAsUserId, name: 'one', sourceInstanceId: 'same' });
  await placeClockFile(home, { runAsUserId, name: 'two', sourceInstanceId: 'same' });
  await placeClockFile(home, { runAsUserId });
  const { clock: bindings, unread } = await readWatchedBindings(triggers);
  expect(bindings.map(({ binding }) => binding.bindingId)).toEqual(['report']);
  expect(Object.fromEntries(unread.map(({ loose, reason }) => [loose.bindingId, reason]))).toEqual({
    zone: expect.stringContaining('clock.timeZone: must be an IANA time zone name'),
    time: expect.stringContaining('clock.at: must be a time as "HH:MM"'),
    relative: expect.stringContaining('binding.launch.cwd must be absolute'),
    one: expect.stringContaining('two.json; each binding with clock or attention needs its own'),
    two: expect.stringContaining('one.json; each binding with clock or attention needs its own'),
  });
  expect(unread.map(({ fix }) => fix)).toContain('archon trigger remove zone');
  // A run's hand-off reads these, and a rule about no run must not leave it incomplete.
  expect(await readOnBindings(triggers)).toMatchObject({ bindings: [], unread: [] });
  expect(await readFireOnlyBindings(triggers)).toEqual([]);
});
