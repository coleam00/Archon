/**
 * Why the credential a turn needs cannot be used right now. `reason` is a status evidence,
 * delivery or selection message, never a credential value. `retryable` is true when the
 * check could not decide (a refresh that failed for a network, outage or rate-limit cause),
 * so trying again can work; otherwise the credential itself is broken, or none is chosen.
 * `fix` replaces the default advice; empty when the reason already says what to do.
 */
export interface CredentialFailure {
  reason: string;
  retryable: boolean;
  fix?: string;
}

/**
 * The credential the turn's project or the install chose for the vendor a turn needs
 * cannot be used, or none is chosen. The turn stops rather than run on another account.
 * The message carries no secret, so it is shown as is.
 */
export class ConnectedCredentialUnavailableError extends Error {
  constructor(
    readonly vendor: string,
    failure: CredentialFailure
  ) {
    const action =
      failure.fix ??
      (failure.retryable
        ? 'Try again in a moment; if it keeps failing, store it again in Settings → Agents.'
        : 'Store it again in Settings → Agents, then try again.');
    super(
      [
        `The ${vendor} credential cannot be used: ${failure.reason}`,
        action,
        'The message was not sent, so it did not run on another account.',
      ]
        .filter(part => part !== '')
        .join(' ')
    );
    this.name = 'ConnectedCredentialUnavailableError';
  }
}
