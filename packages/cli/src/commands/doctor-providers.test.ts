import { describe, it, expect, mock, spyOn } from 'bun:test';
import { checkInstalledProviders, checkProviderDiagnostics } from './doctor-providers';
import { doctorCommand } from './doctor';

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
    expect(await doctorCommand([async () => check])).toBe(1);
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
      provider: { diagnose },
      load: async () => config,
    });
    expect(diagnose).toHaveBeenCalledWith({
      assistantConfig: { model: 'chosen' },
      signal: expect.any(AbortSignal),
    });
    await checkProviderDiagnostics('custom', {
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
    const output = spyOn(console, 'log').mockImplementation(() => undefined);
    try {
      expect(await doctorCommand([async () => checks])).toBe(1);
      const rendered = output.mock.calls.flat().join('\n');
      expect(rendered).toContain('✓ custom: One: healthy');
      expect(rendered).toContain('✗ custom: Two: broken Remedy: repair');
      expect(rendered).toContain('! custom: Three: warning');
      expect(rendered).toContain('○ custom: Four: skipped');
    } finally {
      output.mockRestore();
    }
  });

  it('an unavailable diagnostic hook skips, while a hook failure fails with its evidence', async () => {
    expect((await checkProviderDiagnostics('custom', { provider: {} }))[0].status).toBe('skip');
    const checks = await checkProviderDiagnostics('custom', {
      provider: {
        diagnose: async () => {
          throw new Error('plugin failed');
        },
      },
      load: async () => ({ assistants: { claude: {}, codex: {} } }),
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
