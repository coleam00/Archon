/**
 * A watch under the installed wake job records why it exits with a failure in the job's
 * last-pass record, and the next watcher keeps it. The process's exit is the subject, so
 * each case runs a child process.
 */
import { expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { trackTempRoots } from '@archon/paths/test-utils';
import { readWakeLastPass, type WakeLastPass } from '@archon/core/workflows/wake-last-pass';
import { lastPassRecorder } from './wake-job';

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

test('the next watcher keeps the exit of the one before it', async () => {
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
  const definition = join(root, 'job.plist');
  const found = statSync(definition);
  const record = lastPassRecorder({
    path: definition,
    identity: `${String(found.ino)}:${String(found.mtimeMs)}:${String(found.ctimeMs)}`,
    lastPass,
  });
  await record('wake', true, []);
  const next = await read(lastPass);
  expect(next.pid).toBe(process.pid);
  expect(next.lastExit).toEqual(before.lastExit);
  expect(next.lastExit?.code).toBe(1);
});
