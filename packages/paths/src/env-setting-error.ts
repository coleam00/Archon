/**
 * An install setting in the environment is missing or malformed. Its message is shown as is,
 * so it says what is wrong and never holds the value, which may be a secret.
 */
export class EnvSettingError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'EnvSettingError';
  }
}
