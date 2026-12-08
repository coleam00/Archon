// Probe: which running processes name a parent PID that is gone or was reused (older child)?
import { readWindowsProcesses } from '../packages/paths/src/windows-process-tree';

const { rows } = readWindowsProcesses();
const byPid = new Map(rows.map(r => [r.pid, r]));
let unreadable = 0;
for (const r of rows) if (r.created === null) unreadable++;
console.log(`processes=${rows.length} creationUnreadable=${unreadable}`);
for (const r of rows) {
  const parent = byPid.get(r.parentPid);
  const stale = !parent ? 'parent-gone' : parent.created !== null && r.created !== null && r.created < parent.created ? 'parent-pid-reused' : '';
  if (stale) console.log(`${stale}\tpid=${r.pid}\tppid=${r.parentPid}\t${r.name}\tcreated=${r.created === null ? 'unreadable' : 'ok'}`);
}
const chain = (pid: number) => {
  const out: string[] = [];
  for (let r = byPid.get(pid); r && out.length < 12; r = byPid.get(r.parentPid)) out.push(`${r.pid}:${r.name}`);
  return out.join(' <- ');
};
console.log(`self chain: ${chain(process.pid)}`);
for (const r of rows) if (/Runner\./i.test(r.name)) console.log(`runner ${r.pid} ${r.name} ppid=${r.parentPid} parentListed=${byPid.has(r.parentPid)} chain: ${chain(r.pid)}`);
