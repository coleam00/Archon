import { password, isCancel, cancel } from '@clack/prompts';

/**
 * Read a secret from piped stdin (non-TTY) or a masked prompt — never argv.
 * `what` names the secret in messages ("API key", "setup token"). Returns `null`
 * when there is no usable secret (prompt cancelled, or empty stdin — the message
 * is printed here); a non-null result is always non-blank.
 */
export async function readSecret(what: string, provider: string): Promise<string | null> {
  if (!process.stdin.isTTY) {
    const piped = (await Bun.stdin.text()).trim();
    if (!piped) {
      console.error(`No ${what} provided on stdin.`);
      return null;
    }
    return piped;
  }
  const entered = await password({
    message: `Paste your ${what} for '${provider}':`,
    validate: v => (v?.trim() ? undefined : `${what} must not be empty.`),
  });
  if (isCancel(entered)) {
    cancel('Cancelled.');
    return null;
  }
  return entered.trim();
}
