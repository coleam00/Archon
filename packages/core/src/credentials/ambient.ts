import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

/**
 * Whether `env` carries an ambient cloud credential chain for `vendor`, the one pi-ai's
 * `getEnvApiKey` accepts at run time. Status only: it never reads or returns a secret.
 *
 * A copy, because core stays free of vendor SDKs. `scripts/pi-ambient-conformance.test.ts`
 * pins it to pi-ai. It differs from pi-ai on purpose in two ways: an API key set beside the
 * chain does not hide the chain (the matrix reports keys separately as `installEnv`), and
 * the default ADC file is checked on every call, where pi-ai caches the first answer.
 */
export function isAmbientConfigured(
  vendor: string,
  env: Record<string, string | undefined> = process.env
): boolean {
  if (vendor === 'amazon-bedrock') {
    return !!(
      env.AWS_PROFILE ||
      (env.AWS_ACCESS_KEY_ID && env.AWS_SECRET_ACCESS_KEY) ||
      env.AWS_BEARER_TOKEN_BEDROCK ||
      env.AWS_CONTAINER_CREDENTIALS_RELATIVE_URI ||
      env.AWS_CONTAINER_CREDENTIALS_FULL_URI ||
      env.AWS_WEB_IDENTITY_TOKEN_FILE
    );
  }
  if (vendor === 'google-vertex') {
    const adcPath =
      env.GOOGLE_APPLICATION_CREDENTIALS ||
      join(homedir(), '.config', 'gcloud', 'application_default_credentials.json');
    const hasProject = !!(env.GOOGLE_CLOUD_PROJECT || env.GCLOUD_PROJECT);
    return existsSync(adcPath) && hasProject && !!env.GOOGLE_CLOUD_LOCATION;
  }
  return false;
}
