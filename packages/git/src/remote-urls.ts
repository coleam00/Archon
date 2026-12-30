import { maskRemoteCredentialsInText } from '@archon/paths/git-remote';
import { execFileAsync } from './exec';

const CONFIG_TIMEOUT_MS = 5000;

/**
 * The remote that holds a repository's previous address while a checkout follows a rename or
 * transfer, so one remote matches the project's recorded one at every step. It lives for one
 * command, or until an interrupted one is repeated. It is never the repository's default
 * remote (`chooseRemote`).
 */
export const PREVIOUS_REMOTE = 'archon-previous';
/** Tells a remote {@link holdPreviousRemote} made from one the operator gave the same name. */
const PREVIOUS_MARK = `remote.${PREVIOUS_REMOTE}.archonfollow`;

/** One `git config --local` read; undefined when nothing matches, which git answers with exit 1. */
async function readConfig(repoPath: string, args: string[]): Promise<string | undefined> {
  try {
    return (
      await execFileAsync('git', ['-C', repoPath, 'config', '--local', ...args], {
        timeout: CONFIG_TIMEOUT_MS,
      })
    ).stdout;
  } catch (error) {
    if ((error as { code?: unknown }).code === 1) return undefined;
    throw error;
  }
}

async function writeConfig(repoPath: string, args: string[]): Promise<void> {
  await execFileAsync('git', ['-C', repoPath, 'config', '--local', ...args], {
    timeout: CONFIG_TIMEOUT_MS,
  });
}

/** Every local `remote.*.url` and `remote.*.pushurl` value, grouped by config key. */
export async function listRemoteUrls(repoPath: string): Promise<Map<string, string[]>> {
  const listed = await readConfig(repoPath, [
    '-z',
    '--get-regexp',
    '^remote\\..*\\.(url|pushurl)$',
  ]);
  const urlsByKey = new Map<string, string[]>();
  for (const entry of listed?.split('\0') ?? []) {
    const newline = entry.indexOf('\n');
    if (newline === -1) continue;
    const key = entry.slice(0, newline);
    urlsByKey.set(key, [...(urlsByKey.get(key) ?? []), entry.slice(newline + 1)]);
  }
  return urlsByKey;
}

/**
 * Replace `from` with `to` in one config key {@link listRemoteUrls} answered. `from` must be a
 * value the key holds: git adds `to` beside the others when it is not. A failure names the key
 * and holds neither URL's login.
 */
export async function replaceRemoteUrl(
  repoPath: string,
  key: string,
  from: string,
  to: string
): Promise<void> {
  try {
    await writeConfig(repoPath, ['--fixed-value', '--replace-all', key, to, from]);
  } catch (error) {
    // The original is not kept as a cause: it carries both URLs as arguments.
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(`Failed to rewrite ${key}: ${maskRemoteCredentialsInText(detail, [from, to])}`);
  }
}

/** Whether the checkout's {@link PREVIOUS_REMOTE} is Archon's (`held`), the operator's, or absent. */
export async function previousRemote(repoPath: string): Promise<'none' | 'held' | 'operator'> {
  if ((await readConfig(repoPath, ['--get', PREVIOUS_MARK])) !== undefined) return 'held';
  const section = `^remote\\.${PREVIOUS_REMOTE}\\.`;
  return (await readConfig(repoPath, ['--get-regexp', section])) === undefined
    ? 'none'
    : 'operator';
}

/** Point {@link PREVIOUS_REMOTE} at `url`. The mark comes first, so a remote with a URL has it. */
export async function holdPreviousRemote(repoPath: string, url: string): Promise<void> {
  await writeConfig(repoPath, [PREVIOUS_MARK, 'true']);
  await writeConfig(repoPath, [`remote.${PREVIOUS_REMOTE}.url`, url]);
}

/** Remove a {@link PREVIOUS_REMOTE} that {@link previousRemote} says is `held`. */
export async function releasePreviousRemote(repoPath: string): Promise<void> {
  await writeConfig(repoPath, ['--remove-section', `remote.${PREVIOUS_REMOTE}`]);
}
