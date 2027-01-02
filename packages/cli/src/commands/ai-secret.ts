import { readSecretInput } from '../utils/read-secret';

/**
 * Read an AI credential (`readSecretInput`), without the whitespace around it. `what` names it
 * in messages ("API key", "setup token"). Returns `null` when none was given, with the message
 * printed here; a non-null result is always non-blank.
 */
export async function readSecret(what: string, provider: string): Promise<string | null> {
  const secret = (await readSecretInput(`Paste your ${what} for '${provider}':`))?.trim();
  if (secret) return secret;
  console.error(`No ${what} was given.`);
  return null;
}
