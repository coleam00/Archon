import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';

import { trackTempRoots } from '@archon/paths/test-utils';

import { buildCustomProviderModelsPath, getUserModelsPath } from './request-auth';

// pi 0.84.0+ ships `ModelRuntime.create({ modelsPath })` as the documented
// seam for changing the `models.json` location. The test exercises the
// pre-substitution step that writes a per-call `models.json` against a
// stubbed user models.json (the same shape Pi's `ModelConfig.load` reads).
// We assert the contract — substitution semantics, protected-env handling,
// missing-file / missing-provider fallthrough — not the SDK's.

// Every test points tmpdir() at a root it owns, so the per-call files
// buildCustomProviderModelsPath writes (and the fixture dirs below) are
// removed with that root instead of piling up in the real tmpdir.
// node:os tmpdir() reads TMPDIR on POSIX and TMP/TEMP on Windows.
const trackTempRoot = trackTempRoots();
const TMP_ENV_KEYS = ['TMPDIR', 'TMP', 'TEMP'] as const;
const originalTmpEnv = TMP_ENV_KEYS.map(key => process.env[key]);
const originalAgentDir = process.env.PI_CODING_AGENT_DIR;

function restoreEnv(name: string, value: string | undefined): void {
  if (value === undefined) {
    delete process.env[name];
  } else {
    process.env[name] = value;
  }
}

function createUserModelsDir(apiKeyTemplate?: string, headers?: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), 'archon-pi-user-models-'));
  const provider: Record<string, unknown> = {
    baseUrl: 'https://gateway.example/v1',
    api: 'openai-completions',
    models: [{ id: 'demo' }],
  };
  if (apiKeyTemplate !== undefined) provider.apiKey = apiKeyTemplate;
  if (headers !== undefined) provider.headers = headers;
  writeFileSync(join(dir, 'models.json'), JSON.stringify({ providers: { mygw: provider } }));
  process.env.PI_CODING_AGENT_DIR = dir;
  return dir;
}

function writeUserModelsJson(content: string): void {
  const dir = mkdtempSync(join(tmpdir(), 'archon-pi-user-models-'));
  writeFileSync(join(dir, 'models.json'), content);
  process.env.PI_CODING_AGENT_DIR = dir;
}

/** Builds the per-call file for `mygw` and returns its provider entry, or undefined when none is written. */
function build(
  env: Record<string, string>,
  protectedEnvKeys: string[] = []
): Record<string, unknown> | undefined {
  const path = buildCustomProviderModelsPath({ provider: 'mygw', env, protectedEnvKeys });
  if (path === undefined) return undefined;
  const written = JSON.parse(readFileSync(path, 'utf-8')) as {
    providers: Record<string, Record<string, unknown>>;
  };
  // Only the scoped provider is carried into the per-call file.
  expect(Object.keys(written.providers)).toEqual(['mygw']);
  return written.providers.mygw;
}

describe('buildCustomProviderModelsPath', () => {
  beforeEach(() => {
    const root = trackTempRoot(mkdtempSync(join(tmpdir(), 'archon-pi-request-auth-')));
    for (const key of TMP_ENV_KEYS) process.env[key] = root;
    process.env.PI_CODING_AGENT_DIR = '/nonexistent';
  });

  afterEach(() => {
    TMP_ENV_KEYS.forEach((key, i) => restoreEnv(key, originalTmpEnv[i]));
    restoreEnv('PI_CODING_AGENT_DIR', originalAgentDir);
  });

  test('substitutes ${VAR} in apiKey and headers against env, leaving everything else as written', () => {
    createUserModelsDir('prefix-${MYGW_API_KEY}', {
      'X-Project': '${MYGW_PROJECT}',
      'X-Static': 'literal-value',
    });
    expect(build({ MYGW_API_KEY: 'request-secret', MYGW_PROJECT: 'project-123' })).toEqual({
      baseUrl: 'https://gateway.example/v1',
      api: 'openai-completions',
      models: [{ id: 'demo' }],
      apiKey: 'prefix-request-secret',
      headers: { 'X-Project': 'project-123', 'X-Static': 'literal-value' },
    });
  });

  test('only the scoped provider of a multi-provider models.json is written', () => {
    writeUserModelsJson(
      JSON.stringify({
        providers: {
          mygw: { apiKey: 'prefix-${MYGW_API_KEY}' },
          other: { apiKey: 'literal-other' },
        },
      })
    );
    expect(build({ MYGW_API_KEY: 'tok' })).toEqual({ apiKey: 'prefix-tok' });
  });

  test.each([
    // Pi parses the per-call file again, so the escape is written back, not its result.
    ['$$ escapes a literal $', 'price=$$5.00 ${MYGW_API_KEY}', 'price=$$5.00 token'],
    ['$! escapes a literal !', '$!bang ${MYGW_API_KEY}', '$!bang token'],
  ])('%s, and the per-call file keeps the escape', (_name, template, expected) => {
    createUserModelsDir(template);
    expect(build({ MYGW_API_KEY: 'token' })?.apiKey).toBe(expected);
  });

  // No per-call file means Pi reads the user's models.json itself: right when there is
  // nothing to substitute, and the SDK then reports a missing or malformed value itself.
  test.each([
    ['a literal apiKey and no header templates', 'literal-key', {}],
    ['a reference absent from env', 'prefix-${MYGW_API_KEY}', { OTHER_VAR: 'x' }],
    // Writing `apiKey: ""` would fail the SDK's minLength schema and drop the provider.
    // An empty value is missing, so the template survives whole rather than half-substituted.
    [
      'an empty env value, as the SDK treats it',
      '${MYGW_API_KEY}-${MYGW_PROJECT}',
      { MYGW_API_KEY: '', MYGW_PROJECT: 'p' },
    ],
    // A `!` value is a command the SDK runs as written; substituting would change it.
    ['a command-form value', '!get-key --account $MYGW_API_KEY', { MYGW_API_KEY: 'x' }],
    // The SDK keeps an unterminated `${` or a non-identifier name literal.
    ['an unterminated ${', 'prefix-${UNCLOSED', { UNCLOSED: 'x' }],
    ['a non-identifier ${1bad}', '${1bad}', { '1bad': 'x' }],
  ])('writes no file for %s', (_name, template, env) => {
    createUserModelsDir(template);
    expect(build(env)).toBeUndefined();
  });

  test.each([
    ['no models.json', undefined],
    ['invalid JSON', '{not-valid-json'],
    ['a provider entry that is not an object', JSON.stringify({ providers: { mygw: 'x' } })],
    ['no entry for the provider', JSON.stringify({ providers: { other: { apiKey: '${K}' } } })],
  ])('writes no file for %s', (_name, content) => {
    if (content !== undefined) writeUserModelsJson(content);
    expect(build({ MYGW_API_KEY: 'tok', K: 'tok' })).toBeUndefined();
  });

  test('a protected ${VAR} in apiKey and headers becomes a placeholder no env resolves', () => {
    createUserModelsDir('key-${GH_TOKEN}', { Authorization: 'Bearer ${GH_TOKEN}' });
    const written = build({ GH_TOKEN: 'acting-user-secret' }, ['GH_TOKEN']);
    expect(written).toMatchObject({
      apiKey: 'key-${__ARCHON_BLOCKED_GH_TOKEN__}',
      headers: { Authorization: 'Bearer ${__ARCHON_BLOCKED_GH_TOKEN__}' },
    });
    expect(JSON.stringify(written)).not.toContain('acting-user-secret');
  });

  test('an unbraced protected $VAR still forces a per-call file without the value', () => {
    // Without a per-call file, Pi reads the user's models.json and resolves the
    // reference from the host environment.
    createUserModelsDir('$GH_TOKEN');
    const written = build({ GH_TOKEN: 'acting-user-secret' }, ['GH_TOKEN']);
    expect(written).toBeDefined();
    expect(JSON.stringify(written)).not.toContain('acting-user-secret');
  });

  // Regression (R4): the missing-ref bail-out used to discard the placeholder and write no
  // file, so the SDK read the unmodified models.json and the protected value leaked.
  test.each([
    ['the same field', '${GH_TOKEN}${MISSING_VAR}', undefined],
    ['another field', '${GH_TOKEN}', { 'X-Extra': '${MISSING_VAR}' }],
  ])('a protected ref is blocked even with a missing ref in %s', (_name, apiKey, headers) => {
    createUserModelsDir(apiKey, headers);
    const written = build({ GH_TOKEN: 'acting-user-secret' }, ['GH_TOKEN']);
    // The missing ref stays template text so the SDK still reports it.
    expect(JSON.stringify(written)).toContain('${__ARCHON_BLOCKED_GH_TOKEN__}');
    expect(JSON.stringify(written)).toContain('${MISSING_VAR}');
    expect(JSON.stringify(written)).not.toContain('acting-user-secret');
  });

  test('tilde-prefixed PI_CODING_AGENT_DIR is expanded like the SDK expands it', () => {
    // Regression (R3): without tilde expansion the existsSync probe hits a literal `~/`
    // path, substitution is skipped, and the SDK (whose getAgentDir does expand) reads
    // the real models.json with process.env fallback. Asserted on the path resolver:
    // bun's os.homedir() cannot be redirected at runtime.
    process.env.PI_CODING_AGENT_DIR = '~/custom-agent';
    expect(getUserModelsPath()).toBe(join(homedir(), 'custom-agent', 'models.json'));

    process.env.PI_CODING_AGENT_DIR = '/absolute/agent-dir';
    expect(getUserModelsPath()).toBe(join('/absolute/agent-dir', 'models.json'));

    delete process.env.PI_CODING_AGENT_DIR;
    expect(getUserModelsPath()).toBe(join(homedir(), '.pi', 'agent', 'models.json'));
  });
});
