// Probe: when a windowsHide child exits, which processes still name it as their parent?
import { spawn } from 'node:child_process';
import { readWindowsProcesses } from '../packages/paths/src/windows-process-tree';

const hide = process.argv[2] !== 'show';
const rounds = Number(process.argv[3] ?? 200);
const counts: Record<string, number> = {};
const samples: string[] = [];
const bump = (k: string) => (counts[k] = (counts[k] ?? 0) + 1);
for (let i = 0; i < rounds; i++) {
  const before = readWindowsProcesses().takenAt;
  const child = spawn(process.execPath, ['-e', "process.stdout.write('x'); process.exit(1)"], {
    windowsHide: hide,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const pid = child.pid!;
  // While the child runs: its direct children.
  const live = readWindowsProcesses().rows.filter(r => r.parentPid === pid);
  for (const r of live) bump(`live-child:${r.name}`);
  await new Promise<void>(resolve => child.stdout.on('close', () => resolve()));
  const exitSeen = child.exitCode !== null;
  const listing = readWindowsProcesses();
  const rootListed = listing.rows.some(r => r.pid === pid);
  const claimants = listing.rows.filter(r => r.parentPid === pid);
  bump(`stdout-closed exitSeen=${exitSeen} rootListed=${rootListed} claimants=${claimants.length}`);
  for (const c of claimants) {
    const after = c.created !== null && c.created >= before;
    bump(`claimant:${c.name} createdAfterSpawn=${after}`);
    if (samples.length < 10)
      samples.push(`round ${i} root ${pid} listed=${rootListed} claimant ${c.pid} ${c.name} created=${c.created} spawnFloor=${before}`);
  }
  await new Promise<void>(resolve => (child.exitCode !== null ? resolve() : child.on('exit', () => resolve())));
}
console.log(`windowsHide=${hide} rounds=${rounds}`);
for (const [k, v] of Object.entries(counts).sort()) console.log(`${v}\t${k}`);
for (const s of samples) console.log(s);
