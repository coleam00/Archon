// Probe: a tree stop on a root whose PID equals a dead parent's PID. Does it end the
// unrelated processes that still name that PID as their parent (here explorer.exe)?
import { spawn } from 'node:child_process';
import { readWindowsProcesses, terminateWindowsTree } from '../packages/paths/src/windows-process-tree';

const rows = readWindowsProcesses().rows;
const byPid = new Map(rows.map(r => [r.pid, r]));
const victim = rows.find(r => r.name.toLowerCase() === 'explorer.exe' && !byPid.has(r.parentPid));
if (!victim) {
  console.log('no explorer.exe with a gone parent; nothing to probe');
  process.exit(0);
}
const target = victim.parentPid;
console.log(`explorer.exe pid=${victim.pid} names gone parent ${target}`);
const deadline = Date.now() + 9 * 60_000;
let spawned = 0;
while (Date.now() < deadline) {
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore', windowsHide: true });
  spawned++;
  const pid = child.pid!;
  if (pid !== target) {
    child.kill();
    await new Promise(resolve => child.once('exit', resolve));
    continue;
  }
  console.log(`after ${spawned} spawns a child got PID ${pid}`);
  const claimants = readWindowsProcesses().rows.filter(r => r.parentPid === pid).map(r => `${r.pid}:${r.name}`);
  console.log(`processes naming it as parent: ${claimants.join(', ')}`);
  try {
    await terminateWindowsTree(pid);
    console.log('terminateWindowsTree returned');
  } catch (error) {
    console.log(`terminateWindowsTree threw: ${(error as Error).message}`);
  }
  const alive = readWindowsProcesses().rows.some(r => r.pid === victim.pid && r.name === victim.name);
  console.log(`explorer.exe ${victim.pid} still running: ${alive}`);
  process.exit(0);
}
console.log(`no hit after ${spawned} spawns`);
