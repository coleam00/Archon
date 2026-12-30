import { tmpdir } from 'node:os';
import { execFileAsync } from '@archon/git';
import { withoutRepositorySelectors } from '@archon/git/archon-commit';

/**
 * Every way git and ssh ask for a login is closed, so a repository the operator's sign-in
 * cannot read fails instead of waiting for input. Which sign-in is used stays the operator's
 * configuration: credential helpers and `GIT_SSH_COMMAND` are untouched.
 */
const NO_PROMPTS = {
  GIT_TERMINAL_PROMPT: '0',
  // Empty, not unset: git then also skips `core.askPass` and `SSH_ASKPASS`.
  GIT_ASKPASS: '',
  // Git Credential Manager answers from its store and opens no window.
  GCM_INTERACTIVE: 'never',
  // ssh asks on the terminal for a passphrase or an unknown host key. Forced to ask a program
  // instead, it gets a refusal from `false`.
  SSH_ASKPASS_REQUIRE: 'force',
  SSH_ASKPASS: 'false',
};

/**
 * Git as the plugin commands run it, with the operator's own sign-in and no prompts.
 * It never follows an inherited `GIT_DIR` or `GIT_INDEX_FILE`, which a git hook exports, so
 * run from one it cannot write to the repository being committed. Without a `cwd` it runs
 * outside any checkout, so the caller's directory does not decide which sign-in git uses.
 */
export async function pluginGit(
  args: string[],
  {
    env,
    cwd = tmpdir(),
    input,
    timeout = 300_000,
  }: { env?: NodeJS.ProcessEnv; cwd?: string; input?: string; timeout?: number } = {}
): Promise<string> {
  const { stdout } = await execFileAsync('git', args, {
    timeout,
    maxBuffer: 256 * 1024 * 1024,
    env: { ...withoutRepositorySelectors(process.env), ...NO_PROMPTS, ...env },
    cwd,
    ...(input === undefined ? {} : { input }),
  });
  return stdout;
}
