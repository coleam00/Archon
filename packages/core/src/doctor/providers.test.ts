import { afterEach, beforeEach, describe, it, expect, mock } from 'bun:test';
import { PI_CREDENTIALS_CHECK_ID, type CredentialStatus } from '@archon/provider-contract';
import { clearRegistry } from '@archon/providers';
import { registerInProcessProviders } from '@archon/providers/in-process';
import { checkInstalledProviders, checkProviderDiagnostics } from './providers';

describe('provider diagnostics', () => {
  it('no registered providers fails and names the add command', async () => {
    const check = await checkInstalledProviders(
      { get: () => undefined, list: () => [] },
      async () => ({ versions: new Map(), notices: [] })
    );
    expect(check.status).toBe('fail');
    expect(check.message).toContain(
      'No providers installed. Run: archon provider add <claude|codex|pi>'
    );
    expect(check.message).toContain('it does not install that CLI.');
  });

  it('maps provider statuses, preserves remedies, and forwards its configured defaults', async () => {
    const diagnose = mock(async (_request: unknown) => ({
      checks: [
        { id: 'one', label: 'One', status: 'ok' as const, message: 'healthy' },
        { id: 'two', label: 'Two', status: 'fail' as const, message: 'broken', remedy: 'repair' },
        { id: 'three', label: 'Three', status: 'warn' as const, message: 'warning' },
        { id: 'four', label: 'Four', status: 'skip' as const, message: 'skipped' },
      ],
    }));
    const config = { assistants: { claude: {}, codex: {}, custom: { model: 'chosen' } } };
    const checks = await checkProviderDiagnostics('custom', {
      cwd: null,
      provider: { diagnose },
      load: async () => config,
    });
    expect(diagnose).toHaveBeenCalledWith({
      assistantConfig: { model: 'chosen' },
      signal: expect.any(AbortSignal),
    });
    await checkProviderDiagnostics('custom', {
      cwd: null,
      provider: { diagnose },
      load: async () => config,
      models: ['tier-model'],
    });
    expect(diagnose).toHaveBeenLastCalledWith({
      assistantConfig: { model: 'chosen' },
      model: 'tier-model',
      signal: expect.any(AbortSignal),
    });
    expect(checks.map(check => check.status)).toEqual(['pass', 'fail', 'warn', 'skip']);
    expect(checks[1].message).toBe('broken Remedy: repair');
    expect(checks[0].label).toBe('custom: One');
  });

  it('an unavailable diagnostic hook skips, while a hook failure fails with its evidence', async () => {
    const load = async () => ({ assistants: { claude: {}, codex: {} } });
    expect(
      (await checkProviderDiagnostics('custom', { cwd: null, provider: {}, load }))[0].status
    ).toBe('skip');
    const checks = await checkProviderDiagnostics('custom', {
      cwd: null,
      provider: {
        diagnose: async () => {
          throw new Error('plugin failed');
        },
      },
      load,
    });
    expect(checks).toEqual([
      { label: 'custom diagnostics', status: 'fail', message: 'plugin failed' },
    ]);
  });
});

it('a diagnostic deadline fails with the caller evidence', async () => {
  const abort = new AbortController();
  abort.abort(new Error('diagnostic deadline'));
  const checks = await checkProviderDiagnostics('custom', {
    cwd: null,
    provider: {
      diagnose: async ({ signal }) => {
        signal.throwIfAborted();
        return { checks: [] };
      },
    },
    load: async () => ({ assistants: { claude: {}, codex: {} } }),
    signal: abort.signal,
  });
  expect(checks).toEqual([
    { label: 'custom diagnostics', status: 'fail', message: 'diagnostic deadline' },
  ]);
});

it('rows name what selection could not read only when no model resolved', async () => {
  const diagnose = async (request: { model?: string }) => ({
    checks: [
      {
        id: 'credentials',
        label: 'credentials',
        status: request.model ? ('ok' as const) : ('fail' as const),
        message: request.model ? 'usable' : 'requires a model',
        ...(request.model ? {} : { remedy: 'set a model' }),
      },
    ],
  });
  const load = async () => ({ assistants: { claude: {}, codex: {} } });
  const unresolved = ['broken.yaml did not load', 'stored AI settings cannot be used'];
  expect(
    await checkProviderDiagnostics('pi', { cwd: null, provider: { diagnose }, load, unresolved })
  ).toEqual([
    {
      label:
        'pi (model not resolved: broken.yaml did not load; stored AI settings cannot be used): credentials',
      status: 'fail',
      message: 'requires a model Remedy: set a model',
    },
  ]);
  expect(
    await checkProviderDiagnostics('pi', {
      cwd: null,
      provider: { diagnose },
      load,
      unresolved,
      models: ['x'],
    })
  ).toEqual([{ label: 'pi (x): credentials', status: 'pass', message: 'usable' }]);
  expect(
    (await checkProviderDiagnostics('pi', { cwd: null, provider: { diagnose }, load }))[0].label
  ).toBe('pi: credentials');
});

describe("Pi's credentials row", () => {
  beforeEach(() => {
    clearRegistry();
    registerInProcessProviders();
  });
  afterEach(clearRegistry);

  const native = { status: 'fail', message: 'no native login Remedy: set a model or log in' };
  const stored = (status: CredentialStatus, kind: 'api_key' | 'oauth' = 'api_key') => ({
    state: 'stored' as const,
    name: 'work',
    scope: 'install' as const,
    kind,
    getStatus: async () => status,
  });
  const row = async (
    selectStoredCredential: NonNullable<
      Parameters<typeof checkProviderDiagnostics>[1]['selectStoredCredential']
    >,
    resolveCredentialModel: () => Promise<string> = async () => 'google/native-default'
  ) => {
    const rows = await checkProviderDiagnostics('pi', {
      cwd: null,
      load: async () => ({ assistants: { claude: {}, codex: {}, pi: {} } }),
      provider: {
        resolveCredentialModel,
        diagnose: async () => ({
          checks: [
            { id: 'pi-sdk', label: 'Pi SDK', status: 'ok', message: 'loaded' },
            {
              id: PI_CREDENTIALS_CHECK_ID,
              label: 'credentials',
              status: 'fail',
              message: 'no native login',
              remedy: 'set a model or log in',
            },
          ],
        }),
      },
      selectStoredCredential,
    });
    expect(rows[0]).toEqual({ label: 'pi: Pi SDK', status: 'pass', message: 'loaded' });
    return rows[1];
  };

  it.each([
    ['usable', { state: 'usable', source: 'archon' }, 'pass', 'work'],
    ['unusable', { state: 'unusable', source: 'archon', evidence: 'expired' }, 'fail', 'expired'],
    ['unverified', { state: 'check_failed', source: 'archon', evidence: 'busy' }, 'warn', 'busy'],
  ] as const)('reports a stored credential that is %s', async (_case, status, expected, text) => {
    const result = await row(async vendor => {
      expect(vendor).toBe('google');
      return stored(status);
    });
    expect(result).toMatchObject({ status: expected, message: expect.stringContaining(text) });
  });

  it('fails where the selection is refused or cannot be read', async () => {
    expect(await row(async () => ({ state: 'refused', message: 'pick one' }))).toMatchObject({
      status: 'fail',
      message: expect.stringContaining('pick one'),
    });
    expect((await row(() => Promise.reject(new Error('db is gone')))).status).toBe('fail');
  });

  it('keeps the native row when no stored credential reaches Pi', async () => {
    expect(await row(async () => ({ state: 'native' }))).toMatchObject(native);
    const usable = { state: 'usable', source: 'archon' } as const;
    expect(await row(async () => stored(usable, 'oauth'))).toMatchObject(native);
  });

  it('keeps the native rows when no model resolves', async () => {
    const select = mock(async () => ({ state: 'native' as const }));
    expect(await row(select, () => Promise.reject(new Error('no model')))).toMatchObject(native);
    expect(select).not.toHaveBeenCalled();
  });
});
