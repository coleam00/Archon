import {
  mockLogger,
  mockCreateAgentSession,
  mockGetRegisteredProviderIds,
  mockLoaderRuntime,
  mockModelRegistryFind,
  mockResourceLoaderReload,
  consume,
  resetScript,
  scriptedAgentEnd,
} from './provider-test-fixture';
import { describe, expect, test } from 'bun:test';
import { PiProvider } from './provider';

function registration(name: string): (typeof mockLoaderRuntime.pendingProviderRegistrations)[0] {
  return { name, config: { baseUrl: 'http://x' }, extensionPath: `/mock/ext/${name}` };
}

describe('PiProvider extension loader', () => {
  test('a reload that rejects fails the turn with the text that names the setting', async () => {
    process.env.GEMINI_API_KEY = 'sk-test';
    mockResourceLoaderReload.mockImplementationOnce(async () => {
      throw new Error('broken extension');
    });

    const { failure } = await consume(
      new PiProvider().sendQuery('hi', '/tmp', undefined, { model: 'google/gemini-2.5-pro' })
    );

    expect(failure?.class).toBe('unknown');
    expect(failure?.evidence).toContain('Pi extension load failed: broken extension.');
    expect(failure?.evidence).toContain('~/.pi/agent/extensions/');
    expect(failure?.evidence).toContain('assistants.pi.enableExtensions: false');
    expect(mockCreateAgentSession).not.toHaveBeenCalled();
  });

  test('missing extension model points at the extension rather than catalog refresh', async () => {
    mockLoaderRuntime.pendingProviderRegistrations = [registration('cursor')];
    mockModelRegistryFind.mockImplementationOnce(() => undefined);
    mockModelRegistryFind.mockImplementationOnce(() => undefined);
    resetScript(scriptedAgentEnd());

    const { failure } = await consume(
      new PiProvider().sendQuery('hi', '/tmp', undefined, {
        model: 'cursor/removed-model',
      })
    );

    expect(failure?.evidence).toContain('comes from an installed Pi extension');
    expect(failure?.evidence).toContain('Check the extension configuration and model name');
    expect(failure?.evidence).not.toContain('pi update --models');
  });

  test('a provider registration Pi refused is logged and does not fail the turn', async () => {
    process.env.GEMINI_API_KEY = 'sk-test';
    mockLoaderRuntime.pendingProviderRegistrations = [
      registration('cursor'),
      registration('broken'),
    ];
    mockGetRegisteredProviderIds.mockImplementationOnce(() => ['cursor']);
    resetScript(scriptedAgentEnd());

    const { error, failure } = await consume(
      new PiProvider().sendQuery('hi', '/tmp', undefined, { model: 'google/gemini-2.5-pro' })
    );

    expect(error).toBeUndefined();
    expect(failure).toBeUndefined();
    // The host drops a plugin's log record that carries no contract enum value.
    expect(mockLogger.warn.mock.calls).toEqual([
      [
        { piExtensionProvider: 'broken', failureClass: 'misconfigured' },
        'pi.extension_provider_refused',
      ],
    ]);
  });
});
