import { afterEach, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { trackTempRoots } from '@archon/paths/test-utils';
import { isAmbientConfigured } from '../packages/core/src/credentials/ambient';

// Core keeps a copy of pi-ai's ambient credential checks so it stays SDK-free. These tests pin
// the copy to the installed pi-ai for the inputs enumerated below: every combination of the
// AWS sources, and the Vertex ADC file (explicit or default) with project and location. API
// keys are left out, because the copy reports them separately on purpose (see ambient.ts).

const ROOT = resolve(import.meta.dir, '..');
const PI_AI = Bun.resolveSync('@earendil-works/pi-ai/compat', join(ROOT, 'packages/providers'));
const AMBIENT = join(ROOT, 'packages/core/src/credentials/ambient.ts');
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
// pi-ai falls back to process.env for a name the passed env lacks, so these are cleared.
const CLEARED = [
  ...AWS_VARS,
  'GOOGLE_APPLICATION_CREDENTIALS',
  'GOOGLE_CLOUD_PROJECT',
  'GCLOUD_PROJECT',
  'GOOGLE_CLOUD_LOCATION',
  'GOOGLE_CLOUD_API_KEY',
];

type Env = Record<string, string>;

function writeAdc(path: string): string {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, '{}');
  return path;
}

// pi-ai loads node:fs through a dynamic import when its module loads and answers "no ADC" for an
// explicit ADC file until then. An explicit file needs only node:fs and is never cached, so the
// explicit-file test waits until one is accepted, and fails clearly if that never happens.
async function waitForPiAi(
  getEnvApiKey: (provider: string, env?: Env) => string | undefined,
  adcFile: string
): Promise<void> {
  const probe = {
    GOOGLE_APPLICATION_CREDENTIALS: adcFile,
    GOOGLE_CLOUD_PROJECT: 'p',
    GOOGLE_CLOUD_LOCATION: 'l',
  };
  const deadline = Date.now() + 5000;
  while (getEnvApiKey('google-vertex', probe) === undefined) {
    if (Date.now() > deadline) throw new Error('pi-ai env-api-keys never loaded node:fs');
    await Bun.sleep(5);
  }
}

function subsets<T>(items: readonly T[]): T[][] {
  return items.reduce<T[][]>((all, item) => [...all, ...all.map(set => [...set, item])], [[]]);
}

const PROJECTS: Env[] = [
  {},
  { GOOGLE_CLOUD_PROJECT: 'p' },
  { GCLOUD_PROJECT: 'p' },
  { GOOGLE_CLOUD_PROJECT: 'p', GCLOUD_PROJECT: 'p' },
];
const LOCATIONS: Env[] = [{}, { GOOGLE_CLOUD_LOCATION: 'l' }];

const saved = new Map(CLEARED.map(name => [name, process.env[name]]));
afterEach(() => {
  for (const [name, value] of saved) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
});

test('core ambient detection agrees with pi-ai on AWS combinations and explicit ADC files', async () => {
  for (const name of CLEARED) delete process.env[name];
  const root = trackTempRoot(mkdtempSync(join(tmpdir(), 'pi-ambient-')));
  const adcFile = writeAdc(join(root, 'adc.json'));
  const { getEnvApiKey } = (await import(PI_AI)) as {
    getEnvApiKey: (provider: string, env?: Env) => string | undefined;
  };
  await waitForPiAi(getEnvApiKey, adcFile);

  const cases: [string, Env][] = subsets(AWS_VARS).map(set => [
    'amazon-bedrock',
    Object.fromEntries(set.map(name => [name, 'x'])),
  ]);
  for (const credentials of [adcFile, join(root, 'missing.json')])
    for (const project of PROJECTS)
      for (const location of LOCATIONS)
        cases.push([
          'google-vertex',
          { GOOGLE_APPLICATION_CREDENTIALS: credentials, ...project, ...location },
        ]);

  const disagreements = cases
    .filter(
      ([vendor, env]) =>
        isAmbientConfigured(vendor, env) !== (getEnvApiKey(vendor, env) !== undefined)
    )
    .map(([vendor, env]) => `${vendor} ${JSON.stringify(env)}`);
  expect(disagreements).toEqual([]);
});

// The default ADC file lives under the home directory, which the runtime reads once at startup,
// so each file state runs in its own child with a scratch home. pi-ai remembers whether that
// file exists after its first lookup that runs with node:fs, node:os and node:path all loaded;
// a lookup before then answers no and remembers nothing. Project and location are read fresh on
// every call, so one child compares every project and location variant for its file state.
//
// When the file is present, the child repeats the variant that needs it (project and location
// set) until pi-ai accepts it, bounded at 5 s: that first accepted lookup is pi-ai's real first
// answer, not a prefill. When the file is absent, pi-ai answers no whether or not it has loaded,
// so no wait is needed. The child then creates the file and asks core again: core checks on
// every call, while a long-lived pi-ai keeps its first answer.
const VARIANTS = PROJECTS.flatMap(project =>
  LOCATIONS.map(location => ({ ...project, ...location }))
);

function defaultAdcChild(present: boolean): string {
  return `
const { getEnvApiKey } = await import(process.env.PI_AI);
const { isAmbientConfigured } = await import(process.env.AMBIENT);
const { mkdirSync, writeFileSync } = await import('node:fs');
const { dirname } = await import('node:path');
const variants = ${JSON.stringify(VARIANTS)};
const pi = env => getEnvApiKey('google-vertex', env) !== undefined;
if (${present}) {
  const ready = { GOOGLE_CLOUD_PROJECT: 'p', GOOGLE_CLOUD_LOCATION: 'l' };
  const deadline = Date.now() + 5000;
  while (!pi(ready) && Date.now() < deadline) await Bun.sleep(5);
}
const result = {
  pi: variants.map(pi),
  core: variants.map(env => isAmbientConfigured('google-vertex', env)),
};
mkdirSync(dirname(process.env.DEFAULT_ADC), { recursive: true });
writeFileSync(process.env.DEFAULT_ADC, '{}');
result.coreAfterCreate = variants.map(env => isAmbientConfigured('google-vertex', env));
console.log(JSON.stringify(result));
`;
}

const complete = (env: Env): boolean =>
  ('GOOGLE_CLOUD_PROJECT' in env || 'GCLOUD_PROJECT' in env) && 'GOOGLE_CLOUD_LOCATION' in env;

for (const present of [true, false]) {
  test(`core and pi-ai agree on the default ADC file when it is ${present ? 'present' : 'absent'}`, () => {
    const home = trackTempRoot(mkdtempSync(join(tmpdir(), 'pi-ambient-home-')));
    const defaultAdc = join(home, '.config', 'gcloud', 'application_default_credentials.json');
    if (present) writeAdc(defaultAdc);
    const child = Bun.spawnSync([process.execPath, '-e', defaultAdcChild(present)], {
      cwd: ROOT,
      env: {
        ...process.env,
        // An empty value suppresses the name; deleting it would let .env loading restore it.
        ...Object.fromEntries(CLEARED.map(name => [name, ''])),
        HOME: home,
        USERPROFILE: home,
        PI_AI,
        AMBIENT,
        DEFAULT_ADC: defaultAdc,
      },
    });
    const stderr = child.stderr.toString();
    expect({ exitCode: child.exitCode, stderr: child.exitCode === 0 ? '' : stderr }).toEqual({
      exitCode: 0,
      stderr: '',
    });
    const result = JSON.parse(child.stdout.toString()) as Record<string, boolean[]>;
    const expected = VARIANTS.map(env => present && complete(env));
    expect(result).toEqual({
      pi: expected,
      core: expected,
      coreAfterCreate: VARIANTS.map(complete),
    });
  });
}
