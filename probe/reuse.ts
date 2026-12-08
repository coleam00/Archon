// Probe: loop until a child lands on the PID that session 1's csrss.exe and winlogon.exe
// name as their (exited) parent, then end that child. Mode `stop` uses terminateWindowsTree
// (taskkill /T first); mode `exact` ends only the child by its PID.
import { spawn } from 'node:child_process';
import { readWindowsProcesses, terminateWindowsTree } from '../packages/paths/src/windows-process-tree';

const mode = process.argv[2] ?? 'exact';
const rows = readWindowsProcesses().rows;
const byPid = new Map(rows.map(r => [r.pid, r]));
const orphans = rows.filter(r => r.name.toLowerCase() === 'winlogon.exe' && !byPid.has(r.parentPid));
if (orphans.length === 0) {
  console.log('no winlogon.exe with a gone parent; nothing to probe');
  process.exit(0);
}
const target = orphans[0].parentPid;
const named = rows.filter(r => r.parentPid === target).map(r => `${r.pid}:${r.name}`);
console.log(`mode=${mode} target PID ${target}, named as parent by ${named.join(', ')}`);
const deadline = Date.now() + 15 * 60_000;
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
  console.log(`${new Date().toISOString()} after ${spawned} spawns a child got PID ${pid}`);
  if (mode === 'stop') await terminateWindowsTree(pid).catch(e => console.log(`threw: ${e.message}`));
  else child.kill();
  await new Promise(resolve => setTimeout(resolve, 2000));
  const now = readWindowsProcesses().rows;
  for (const p of named) console.log(`${p} still running: ${now.some(r => `${r.pid}:${r.name}` === p)}`);
  process.exit(0);
}
console.log(`no hit after ${spawned} spawns`);
