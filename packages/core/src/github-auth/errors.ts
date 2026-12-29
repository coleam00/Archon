/**
 * Typed errors for the GitHub App auth module.
 *
 * AppNotInstalledError's message is also its public one: it names only the owner,
 * the repository and the install link. AppPrivateKeyError messages never
 * repeat configured values, which may be key material.
 */
import { PublicMessageError } from '../utils/public-message';

export class AppNotInstalledError extends PublicMessageError {
  constructor(
    public readonly owner: string,
    public readonly repo: string,
    public readonly appSlug?: string
  ) {
    const installLink = appSlug ? ` (https://github.com/apps/${appSlug}/installations/new)` : '';
    const message =
      `The Archon GitHub App is not installed on "${owner}". ` +
      `Install it on the ${owner} account${installLink} ` +
      `to grant Archon access to ${owner}/${repo}.`;
    super(message, { publicMessage: message });
    this.name = 'AppNotInstalledError';
  }
}

export class AppPrivateKeyError extends Error {
  constructor(
    message: string,
    /** Each repair the message names. */
    readonly fixes: readonly string[] = []
  ) {
    super(message);
    this.name = 'AppPrivateKeyError';
  }
}

/** A token was asked for a repository the requesting project's reach does not cover. */
export class OutsideTokenReachError extends Error {
  constructor(
    public readonly project: string,
    public readonly requested: string
  ) {
    super(`${requested} is outside the token reach of ${project}`);
    this.name = 'OutsideTokenReachError';
  }
}
