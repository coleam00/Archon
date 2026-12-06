import { expect, test } from 'bun:test';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { trackTempRoots } from '@archon/paths/test-utils';
import { isAmbientConfigured } from '../packages/core/src/credentials/ambient';

// Core keeps a copy of pi-ai's ambient credential checks so it stays SDK-free. This pins the
// copy to the installed pi-ai: for every env shape below, both must agree on whether Pi would
// authenticate. API keys are left out, and the ADC path is always explicit, because those are
// the two places the copy differs on purpose (see ambient.ts).

const ROOT = resolve(import.meta.dir, '..');
const trackTempRoot = trackTempRoots();

const AWS_VARS = [
  'AWS_PROFILE',
  'AWS_ACCESS_KEY_ID',
  'AWS_SECRET_ACCESS_KEY',
  'AWS_BEARER_TOKEN_BEDROCK',
  'AWS_CONTAINER_CREDENTIALS_RELATIVE_URI',
  'AWS_CONTAINER_CREDENTIALS_FULL_URI',
  'AWS_WEB_IDENTITY_TOKEN_FILE',
] as const;
const GOOGLE_VARS = [
  'GOOGLE_APPLICATION_CREDENTIALS',
  'GOOGLE_CLOUD_PROJECT',
  'GCLOUD_PROJECT',
  'GOOGLE_CLOUD_LOCATION',
  'GOOGLE_CLOUD_API_KEY',
] as const;

type Env = Record<string, string>;

function bedrockCases(): Env[] {
  const cases: Env[] = [{}, { AWS_ACCESS_KEY_ID: 'x', AWS_SECRET_ACCESS_KEY: 'x' }];
  for (const name of AWS_VARS) cases.push({ [name]: 'x' });
  return cases;
}

function vertexCases(adcFile: string): Env[] {
  const cases: Env[] = [];
  for (const credentials of [adcFile, join(adcFile, '..', 'missing.json')])
    for (const project of [{}, { GOOGLE_CLOUD_PROJECT: 'p' }, { GCLOUD_PROJECT: 'p' }] as Env[])
      for (const location of [{}, { GOOGLE_CLOUD_LOCATION: 'l' }] as Env[])
        cases.push({ GOOGLE_APPLICATION_CREDENTIALS: credentials, ...project, ...location });
  return cases;
}

test('core ambient detection agrees with the installed pi-ai on every env shape', async () => {
  const { getEnvApiKey } = (await import(
    Bun.resolveSync('@earendil-works/pi-ai/compat', join(ROOT, 'packages/providers'))
  )) as { getEnvApiKey: (provider: string, env?: Env) => string | undefined };
  // pi-ai loads node:fs through a dynamic import at module load; let it settle.
  await new Promise(resolveTick => setTimeout(resolveTick, 10));

  const adcFile = join(trackTempRoot(mkdtempSync(join(tmpdir(), 'pi-ambient-'))), 'adc.json');
  writeFileSync(adcFile, '{}');

  // pi-ai falls back to process.env for any name the passed env lacks, so clear them.
  const saved = new Map<string, string | undefined>();
  for (const name of [...AWS_VARS, ...GOOGLE_VARS]) {
    saved.set(name, process.env[name]);
    delete process.env[name];
  }
  try {
    const disagreements: string[] = [];
    const cases: [string, Env[]][] = [
      ['amazon-bedrock', bedrockCases()],
      ['google-vertex', vertexCases(adcFile)],
    ];
    for (const [vendor, envs] of cases) {
      for (const env of envs) {
        const pi = getEnvApiKey(vendor, env) !== undefined;
        if (isAmbientConfigured(vendor, env) !== pi)
          disagreements.push(`${vendor} ${JSON.stringify(env)}: pi-ai ${pi}`);
      }
    }
    expect(disagreements).toEqual([]);
  } finally {
    for (const [name, value] of saved) if (value !== undefined) process.env[name] = value;
  }
});
