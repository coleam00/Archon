import { appendFileSync, writeFileSync } from 'node:fs';
import { reenterCliThrough } from '../../test-support/reenter-cli';

// The CLI, except that the processes it starts re-enter this file, and that a run's owner
// (`trigger execute`) logs every signal it sends. The owner creates the log as it loads, so a
// missing log means the owner ran something else.
await reenterCliThrough(import.meta.path);

const log = process.env.ARCHON_SPEC_SIGNAL_LOG;
const [group, action] = process.argv.slice(2);
if (log && group === 'trigger' && action === 'execute') {
  writeFileSync(log, '');
  const kill = process.kill.bind(process);
  process.kill = (pid, signal) => {
    appendFileSync(log, `${JSON.stringify({ pid, signal: signal ?? 'SIGTERM' })}\n`);
    return kill(pid, signal);
  };
}
await import('../../cli');
