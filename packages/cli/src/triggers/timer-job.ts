/**
 * The command line of a timer binding's job: `trigger schedule install` writes it, and
 * `trigger check` and `pack bindings --apply` read back from it which file the job fires.
 */
import { resolve } from 'node:path';
import { scheduledCliProgramArguments } from '../utils/cli-program-arguments';

/** The arguments a timer's job runs: `trigger fire` on its binding file. */
export function timerProgramArguments(configPath: string): [string, ...string[]] {
  // `--config`, not `--binding`: the job an earlier release installed under the same id
  // spells it that way, and a reinstall compares the definitions before replacing one.
  return [...scheduledCliProgramArguments(), 'trigger', 'fire', '--config', configPath];
}

/** The config path a timer's `trigger fire` job names, whatever flag `schedule install` wrote it with. */
export function timerConfigPath(programArguments: readonly string[]): string | undefined {
  const fire = programArguments.findIndex(
    (argument, index) => argument === 'trigger' && programArguments[index + 1] === 'fire'
  );
  if (fire === -1) return undefined;
  // Timers written before the flag was renamed still carry `--config`; a job is read as it
  // was written, so both spellings name the binding file here.
  const flag = [
    programArguments.indexOf('--binding', fire + 2),
    programArguments.indexOf('--config', fire + 2),
  ]
    .filter(index => index !== -1)
    .sort((left, right) => left - right)[0];
  const path = flag === undefined ? undefined : programArguments[flag + 1];
  return path === undefined ? undefined : resolve(path);
}
