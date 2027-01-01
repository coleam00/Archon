/**
 * The server's tick starts the clock times of the hosts it drains, and leaves the others owed. Its
 * attention loop ends with it.
 */
import { afterEach, expect, setSystemTime, test } from 'bun:test';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createFileWorkflowHost } from '@archon/core/workflows/file-host';
import { minutesPastEight, placeClockFile } from '@archon/core/workflows/clock-rules.test-fixture';
import { trackTempRoots } from '@archon/paths/test-utils';
import { ruleStarts } from './rule-starts';

const track = trackTempRoots();
const saved = process.env.ARCHON_HOME;
afterEach(() => {
  setSystemTime();
  if (saved === undefined) delete process.env.ARCHON_HOME;
  else process.env.ARCHON_HOME = saved;
});

test('ticks start a due time once and ask for a drain; a rule on another host waits for its own', async () => {
  const home = track(await mkdtemp(join(tmpdir(), 'archon-clock-starts-')));
  process.env.ARCHON_HOME = home;
  const host = await createFileWorkflowHost(join(home, 'store'));
  const user = await host.records.users.findOrCreateUserByPlatformIdentity('cli', 'operator');
  if (!user) throw new Error('Expected a user');
  await placeClockFile(home, { runAsUserId: user.id, hostId: 'server' });
  await placeClockFile(home, { runAsUserId: user.id, name: 'elsewhere', hostId: 'other' });
  setSystemTime(minutesPastEight(2, 1));

  const drains = Promise.withResolvers<void>();
  let asked = 0;
  const { tick, stop } = await ruleStarts(host, ['server'], () => {
    asked += 1;
    drains.resolve();
  });
  tick();
  // A tick during the pass is skipped.
  tick();
  await drains.promise;
  const receipts = await host.deps.store.listStartReceipts(10);
  expect(receipts.map(({ sourceInstanceId }) => sourceInstanceId)).toEqual(['report']);
  expect(asked).toBe(1);
  await stop();
});
