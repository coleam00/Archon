import { getArchonHome } from '@archon/paths/archon-paths';
import { archonCliInvocation } from '@archon/paths/cli-command';
import { writeStdout } from '../utils/stdout';
import { childExit, type CliExit } from '../utils/exit-codes';

/**
 * `archon doctor --cwd <dir>`: start this install's CLI again in `cwd`, so doctor checks what it
 * checks when run there. With `--json`, that doctor's document names the directory and is all of
 * stdout. Returns the exit code of that doctor.
 */
export async function doctorInDirectory(
  cwd: string,
  values: Readonly<Record<string, unknown>>,
  inheritedEnv: NodeJS.ProcessEnv
): Promise<CliExit> {
  if (!values.json)
    await writeStdout(`Checking ${cwd}. Run any command suggested below from there.\n\n`);
  const flags = ['json', 'quiet', 'verbose'].filter(flag => values[flag]).map(flag => `--${flag}`);
  const env = { ...inheritedEnv };
  // A relative ARCHON_HOME names a directory under the shell's, not under `cwd`.
  if (env.ARCHON_HOME) env.ARCHON_HOME = getArchonHome(inheritedEnv);
  // No `--cwd` for the child: a symlinked path never equals its `process.cwd()`, so it would
  // start itself again forever.
  const child = Bun.spawn([...archonCliInvocation(), 'doctor', ...flags], {
    cwd,
    env,
    stdio: ['inherit', 'inherit', 'inherit'],
  });
  return childExit(await child.exited);
}
