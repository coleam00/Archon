/**
 * Typed errors for the GitHub App auth module.
 *
 * AppNotInstalledError's message is shown as is: it names the owner, the repository
 * and the install link. AppPrivateKeyError messages never
 * repeat configured values, which may be key material.
 */
import { EnvSettingError } from '@archon/paths/env-setting-error';

export class AppNotInstalledError extends Error {
  constructor(
    public readonly owner: string,
    public readonly repo: string,
    public readonly appSlug?: string
  ) {
    const installLink = appSlug ? ` (https://github.com/apps/${appSlug}/installations/new)` : '';
    super(
      `The Archon GitHub App is not installed on "${owner}". ` +
        `Install it on the ${owner} account${installLink} ` +
        `to grant Archon access to ${owner}/${repo}.`
    );
    this.name = 'AppNotInstalledError';
  }
}

export class AppPrivateKeyError extends EnvSettingError {
  constructor(message: string) {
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
