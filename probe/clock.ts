// Probe: does Date.now() agree with the FILETIME clock that stamps process creation?
import { spawn } from 'node:child_process';
import { readWindowsProcesses } from '../packages/paths/src/windows-process-tree';

const ft = (ms: number) => (BigInt(Math.floor(ms)) + 11_644_473_600_000n) * 10_000n;
for (let i = 0; i < 5; i++) {
  const before = Date.now();
  const listing = readWindowsProcesses();
  const after = Date.now();
  console.log(`takenAt - ft(before) = ${Number(listing.takenAt - ft(before)) / 10_000} ms; ft(after) - takenAt = ${Number(ft(after) - listing.takenAt) / 10_000} ms`);
  const spawnedAt = Date.now();
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore', windowsHide: true });
  await new Promise(r => setTimeout(r, 300));
  const row = readWindowsProcesses().rows.find(r => r.pid === child.pid);
  console.log(`child created - ft(spawnedAt) = ${row?.created == null ? 'unread' : Number(row.created - ft(spawnedAt)) / 10_000} ms`);
  child.kill();
  await new Promise(r => setTimeout(r, 200));
}
