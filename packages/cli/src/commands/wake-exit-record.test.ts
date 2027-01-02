/**
 * A watch under the installed wake job records why it exits with a failure in the job's
 * last-pass record, and the next watcher keeps it. The process's exit is the subject, so
 * those cases run a child process. A record the watch cannot write is logged and carried
 * into the next one it writes.
 */
import { expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { trackTempRoots } from '@archon/paths/test-utils';
import { readWakeLastPass, type WakeLastPass } from '@archon/core/workflows/wake-last-pass';
import { lastPassRecorder, type FollowedWakeJob, type RecordWriteFailure } from './wake-job';

const track = trackTempRoots();
const fresh = (): string => track(mkdtempSync(join(tmpdir(), 'archon-wake-exit-')));

const SECRET = 'ghp_wakeexitsecretvalue0000000000000000';

/** Runs a child that follows a fake job whose record is at `lastPass`, then ends as `how`. */
async function watcher(root: string, lastPass: string, how: string): Promise<number> {
  const definition = join(root, 'job.plist');
  writeFileSync(definition, 'job');
  const script = join(root, `${how}.ts`);
  writeFileSync(
    script,
    `import { recordFatalWakeExit } from ${JSON.stringify(join(import.meta.dir, 'wake-job.ts'))};
const fatal = recordFatalWakeExit(
  { path: ${JSON.stringify(definition)}, identity: 'x', lastPass: ${JSON.stringify(lastPass)} },
  75
);
const how = ${JSON.stringify(how)};
const secret = process.env.GITHUB_TOKEN;
if (how === 'reported') { fatal.failed('could not load sources: token ' + secret); process.exit(1); }
if (how === 'thrown') setTimeout(() => { throw new Error('store closed under token ' + secret); }, 1);
if (how === 'rejected') setTimeout(() => { void Promise.reject(new Error('read failed')); }, 1);
if (how === 'engine') process.exit(75);
`
  );
  // From the temp root: the package's test preload must not load into the child.
  const child = Bun.spawn([process.execPath, script], {
    cwd: root,
    env: { ...process.env, GITHUB_TOKEN: SECRET },
    stdout: 'ignore',
    stderr: 'ignore',
  });
  return await child.exited;
}

/** The record through the reader `trigger check` and `wake schedule status` use. */
async function read(path: string): Promise<WakeLastPass> {
  const recorded = await readWakeLastPass(path);
  if (recorded.kind !== 'read') throw new Error(`no readable record: ${JSON.stringify(recorded)}`);
  return recorded.pass;
}

test.each([
  ['reported', 'could not load sources'],
  ['thrown', 'uncaught exception: store closed under token'],
  ['rejected', 'unhandled rejection: read failed'],
])(
  'a watch that ends with a failure (%s) records it, without secret values',
  async (how, reason) => {
    const root = fresh();
    const lastPass = join(root, `${how}.last-pass.json`);
    expect(await watcher(root, lastPass, how)).toBe(1);
    const { lastExit } = await read(lastPass);
    expect(lastExit?.code).toBe(1);
    expect(lastExit?.reason).toContain(reason);
    expect(lastExit?.reason).not.toContain(SECRET);
  }
);

test('the engine-changed restart records no exit', async () => {
  const root = fresh();
  const lastPass = join(root, 'engine.last-pass.json');
  expect(await watcher(root, lastPass, 'engine')).toBe(75);
  expect(() => readFileSync(lastPass)).toThrow();
});

/** A job whose definition file exists, recording at `lastPass`. */
function followed(root: string, lastPass: string): FollowedWakeJob {
  const definition = join(root, 'job.plist');
  writeFileSync(definition, 'job');
  const found = statSync(definition);
  return {
    path: definition,
    identity: `${String(found.ino)}:${String(found.mtimeMs)}:${String(found.ctimeMs)}`,
    lastPass,
    key: 'key',
    installation: undefined,
    revision: undefined,
    restartSeconds: 5,
  };
}

test('a record that cannot be written never fails the pass, is logged once per error and shows in the next record', async () => {
  const root = fresh();
  // A file where the record's directory should be: no write can make the record.
  const schedules = join(root, 'schedules');
  writeFileSync(schedules, 'not a directory');
  const lastPass = join(schedules, 'job.last-pass.json');
  const warned: RecordWriteFailure[] = [];
  const record = lastPassRecorder(followed(root, lastPass), undefined, failure =>
    warned.push(failure)
  );
  await record('wake', true, []);
  await record('observe', false, ['rate limited']);
  expect(warned).toHaveLength(1);
  const [failure] = warned;
  expect(failure?.path).toBe(lastPass);
  expect(failure?.code).toEqual(expect.any(String));

  // The directory is gone, as on the factory install: the next pass creates it.
  rmSync(schedules);
  await record('wake', true, []);
  const recorded = await read(lastPass);
  expect(recorded.lastFailure?.errors).toEqual(['rate limited']);
  expect(recorded.lastRecordFailure).toMatchObject({ path: lastPass, error: failure?.error });
  const gap = recorded.lastRecordFailure;
  expect(Date.parse(gap?.since ?? '')).toBeLessThanOrEqual(Date.parse(gap?.at ?? ''));

  // A recurrence after a write succeeded is logged again.
  rmSync(schedules, { recursive: true });
  writeFileSync(schedules, 'not a directory');
  await record('wake', true, []);
  expect(warned).toHaveLength(2);
});

test('an outage whose error alternates logs each distinct error once', async () => {
  const root = fresh();
  const codes = ['ENOSPC', 'EACCES', 'ENOSPC'];
  const warned: RecordWriteFailure[] = [];
  const record = lastPassRecorder(
    followed(root, join(root, 'job.last-pass.json')),
    async path => {
      const code = codes.shift() ?? 'ENOSPC';
      throw Object.assign(new Error(`${code}: write failed, open '${path}'`), { code });
    },
    failure => warned.push(failure)
  );
  for (let pass = 0; pass < 3; pass += 1) await record('wake', true, []);
  expect(warned.map(failure => failure.code)).toEqual(['ENOSPC', 'EACCES']);
});

test('the next watcher keeps the exit of the one before it, and since when the job fails until a wake pass succeeds', async () => {
  const root = fresh();
  const lastPass = join(root, 'kept.last-pass.json');
  // A healthy record first, as a watcher that passed leaves it.
  writeFileSync(
    lastPass,
    JSON.stringify({ at: '2026-12-07T00:00:00.000Z', pid: 1, ok: true, parts: {} })
  );
  expect(await watcher(root, lastPass, 'thrown')).toBe(1);
  const before = await read(lastPass);
  expect(before.ok).toBe(true);
  const since = before.lastExit?.at;
  expect(before.failing).toMatchObject({ since, reason: before.lastExit?.reason });
  const record = lastPassRecorder(followed(root, lastPass));
  // Only a wake pass says whether the job works again.
  await record('retention', true, []);
  expect((await read(lastPass)).failing).toEqual(before.failing);
  await record('wake', false, ['database unavailable']);
  expect((await read(lastPass)).failing).toMatchObject({ since, reason: 'database unavailable' });
  await record('wake', true, []);
  const next = await read(lastPass);
  expect(next.failing).toBeUndefined();
  expect(next.pid).toBe(process.pid);
  expect(next.lastExit).toEqual(before.lastExit);
  expect(next.lastExit?.code).toBe(1);
});
