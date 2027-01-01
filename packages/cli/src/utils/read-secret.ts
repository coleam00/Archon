import { isCancel, password } from '@clack/prompts';
import { readStdin } from './data-file';

/**
 * Read a secret from standard input, never argv: what is piped, without its one final line
 * break (`echo` adds one), or what is typed at a masked prompt on a terminal. The prompt goes to
 * stderr, so stdout stays the command's answer. Null when nothing was piped or the prompt was
 * cancelled.
 */
export async function readSecretInput(prompt: string): Promise<string | null> {
  if (!process.stdin.isTTY) return (await readStdin()).replace(/\r?\n$/, '') || null;
  const entered = await password({
    message: prompt,
    output: process.stderr,
    validate: value => (value ? undefined : 'It must not be empty.'),
  });
  return isCancel(entered) ? null : entered;
}
