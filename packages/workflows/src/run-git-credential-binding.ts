/**
 * The credential a process presents to Archon's loopback git credential source
 * (`git-credential-source.ts` in `@archon/core`), which hands out GitHub App installation
 * tokens.
 *
 * The value is `<holder>.<secret>`: the holder is a run id, or `engine` for the own git of
 * the process that hosts the source. Only the secret's sha256 is kept: in the run's metadata
 * for a run, in that process's memory for the engine. The source compares hashes, so neither the database
 * nor a log holds a usable credential.
 *
 * This binds a token request to the run that makes it; it does not isolate processes.
 * Agents run as the same OS user as the server, and that user can read another process's
 * environment, so a hostile process could present another holder's credential. Only a
 * container isolation provider separates them.
 */
import { createHash, randomBytes, timingSafeEqual } from 'crypto';

/** The environment key the git credential helper and the `gh` shim read. */
export const GIT_CREDENTIAL_ENV_KEY = 'ARCHON_GIT_CREDENTIAL';

/** The run metadata key holding the sha256 of the run's current secret. */
export const GIT_CREDENTIAL_HASH_METADATA_KEY = 'git_credential_sha256';

/** The holder that names the source's hosting process's own git, which no run id can equal. */
export const ENGINE_GIT_CREDENTIAL_HOLDER = 'engine';

/**
 * The project a token is minted for: a repository project, which always reaches its own
 * repository, or a folder project (`_folder/<slug>`), which reaches only what the install's
 * `githubApp.tokenRepositories` lists for it.
 */
export type GitHubTokenProject =
  | { kind: 'repository'; owner: string; repo: string }
  | { kind: 'folder'; slug: string };

export interface GitCredential {
  holder: string;
  secret: string;
}

/** A fresh credential for `holder`; the caller stores {@link hashGitCredentialSecret} of its secret. */
export function newGitCredential(holder: string): GitCredential {
  return { holder, secret: randomBytes(32).toString('hex') };
}

export function formatGitCredential({ holder, secret }: GitCredential): string {
  return `${holder}.${secret}`;
}

/** Split a presented value; null when it is not `<holder>.<secret>`. */
export function parseGitCredential(value: string): GitCredential | null {
  const dot = value.indexOf('.');
  if (dot <= 0 || dot === value.length - 1) return null;
  return { holder: value.slice(0, dot), secret: value.slice(dot + 1) };
}

export function hashGitCredentialSecret(secret: string): string {
  return createHash('sha256').update(secret).digest('hex');
}

/** Whether `secret` hashes to `expectedHash`, compared in constant time. */
export function gitCredentialMatches(secret: string, expectedHash: string): boolean {
  const actual = Buffer.from(hashGitCredentialSecret(secret), 'hex');
  const expected = Buffer.from(expectedHash, 'hex');
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}
