import { describe, expect, test } from 'bun:test';

import { InvalidProviderRunConfigError, type ProviderConfigScope } from '@archon/provider-contract';
import { PI_SHELL_TIMEOUT_MAX_MS, parsePiConfig, resolvePiExtensionSettings } from './config';
import { getRegistration } from '../../registry';
import { registerPiProvider } from './registration';

describe('parsePiConfig', () => {
  test('keeps every well-typed field, including per-node overrides', () => {
    const config = {
      model: 'google/gemini-2.5-pro',
      enableExtensions: false,
      interactive: true,
      extensionFlags: { plan: true, profile: 'Default' },
      env: { PLANNOTATOR_REMOTE: '1' },
      maxConcurrent: 1,
      shellTimeoutMs: 1_800_000,
      nodes: {
        implement: { interactive: false, extensionFlags: { plan: false } },
        plan: { enableExtensions: true },
      },
    };
    expect(parsePiConfig({ ...config, futureField: 'x' })).toEqual(config);
  });

  // The parser is lenient: the registration path below is what refuses bad config.
  test.each([
    ['model', 123],
    ['enableExtensions', 'yes'],
    ['interactive', 1],
    ['extensionFlags', 'plan=true'],
    ['env', ['A=1']],
    ['nodes', null],
    ['maxConcurrent', 0],
    ['maxConcurrent', 1.5],
    ['shellTimeoutMs', 0],
    ['shellTimeoutMs', 1.5],
    ['shellTimeoutMs', '30m'],
  ])('drops a malformed %s %p', (key, value) => {
    expect(parsePiConfig({ [key]: value })).toEqual({});
  });

  test('drops malformed entries inside maps and node overrides, keeping the valid ones', () => {
    expect(
      parsePiConfig({
        extensionFlags: { plan: true, bogus: 42, nested: { x: 1 } },
        env: { GOOD: 'yes', BOOL: true, NULLISH: null },
        nodes: {
          implement: { interactive: 'no', extensionFlags: { plan: false, bogus: 42 } },
          notAnObject: 'implement',
          nullish: null,
        },
      })
    ).toEqual({
      extensionFlags: { plan: true },
      env: { GOOD: 'yes' },
      nodes: { implement: { extensionFlags: { plan: false } } },
    });
  });
});

// The in-process registration tests use: it must parse as the host's descriptor path does.
function parseRegisteredPiConfig(raw: Record<string, unknown>, scope: ProviderConfigScope) {
  registerPiProvider();
  return getRegistration('pi').parseConfig(raw, scope);
}

describe('Pi registration config parsing', () => {
  test('refuses a model without a Pi vendor prefix', () => {
    expect(() => parseRegisteredPiConfig({ model: 'minimax-m3' }, 'run')).toThrow(
      expect.objectContaining({ fieldPath: 'model' })
    );
  });

  test.each([
    ['env', { TOKEN: 'secret' }],
    ['maxConcurrent', 2],
  ] as const)(
    'accepts process-scoped %s globally and refuses it for repositories and runs',
    (key, value) => {
      expect(parseRegisteredPiConfig({ [key]: value }, 'install')).toEqual({ [key]: value });
      expect(() => parseRegisteredPiConfig({ [key]: value }, 'run')).toThrow(/process/);
      expect(() => parseRegisteredPiConfig({ [key]: value }, 'run')).toThrow(
        '~/.archon/config.yaml'
      );
    }
  );

  // Above Pi's bound every command fails before it spawns, so a deadline the SDK cannot honour
  // is refused where it is written, not at the first node that runs a shell command. It is read
  // per turn, so unlike env and the concurrency cap a run layer may set it.
  test('a run may set the shell deadline up to the largest Pi accepts, and no higher', () => {
    expect(parseRegisteredPiConfig({ shellTimeoutMs: PI_SHELL_TIMEOUT_MAX_MS }, 'run')).toEqual({
      shellTimeoutMs: PI_SHELL_TIMEOUT_MAX_MS,
    });
    expect(() =>
      parseRegisteredPiConfig({ shellTimeoutMs: PI_SHELL_TIMEOUT_MAX_MS + 1 }, 'run')
    ).toThrow(expect.objectContaining({ fieldPath: 'shellTimeoutMs' }));
  });

  test.each([
    ['env', { TOKEN: 1 }, 'env.TOKEN'],
    ['maxConcurrent', 0, 'maxConcurrent'],
    ['maxConcurrent', 1.5, 'maxConcurrent'],
  ] as const)('rejects a malformed %s in config.yaml', (key, value, field) => {
    try {
      parseRegisteredPiConfig({ [key]: value }, 'install');
      throw new Error('expected a rejection');
    } catch (error) {
      expect((error as InvalidProviderRunConfigError).fieldPath).toBe(field);
    }
  });
});

describe('resolvePiExtensionSettings', () => {
  test('defaults: extensions + interactive on, no flags', () => {
    expect(resolvePiExtensionSettings({}, undefined)).toEqual({
      enableExtensions: true,
      interactive: true,
      extensionFlags: undefined,
    });
  });

  test('no nodeId (direct chat) uses assistant-level settings and ignores nodes', () => {
    expect(
      resolvePiExtensionSettings(
        {
          interactive: true,
          extensionFlags: { plan: true },
          nodes: { implement: { interactive: false, extensionFlags: { plan: false } } },
        },
        undefined
      )
    ).toEqual({
      enableExtensions: true,
      interactive: true,
      extensionFlags: { plan: true },
    });
  });

  test('nodeId without a matching override uses assistant-level settings', () => {
    expect(
      resolvePiExtensionSettings(
        {
          extensionFlags: { plan: true },
          nodes: { implement: { interactive: false } },
        },
        'review'
      )
    ).toEqual({
      enableExtensions: true,
      interactive: true,
      extensionFlags: { plan: true },
    });
  });

  test('node extensionFlags can grant a flag only to the planner node', () => {
    const config = { nodes: { plan: { extensionFlags: { plan: true } } } };
    expect(resolvePiExtensionSettings(config, 'plan').extensionFlags).toEqual({ plan: true });
    expect(resolvePiExtensionSettings(config, 'implement').extensionFlags).toBeUndefined();
  });

  test('node enableExtensions: false clamps interactive even when base interactive is true', () => {
    expect(
      resolvePiExtensionSettings(
        { interactive: true, nodes: { implement: { enableExtensions: false } } },
        'implement'
      )
    ).toEqual({
      enableExtensions: false,
      interactive: false,
      extensionFlags: undefined,
    });
  });

  test('a node override sets interactive for that node only, in either direction', () => {
    const config = { interactive: false, nodes: { plan: { interactive: true } } };
    expect(resolvePiExtensionSettings(config, 'plan').interactive).toBe(true);
    expect(resolvePiExtensionSettings(config, 'implement').interactive).toBe(false);
    const headless = { interactive: true, nodes: { implement: { interactive: false } } };
    expect(resolvePiExtensionSettings(headless, 'implement').interactive).toBe(false);
  });

  test('base enableExtensions: false clamps interactive unless the node re-enables extensions', () => {
    const config = {
      enableExtensions: false,
      nodes: { plan: { enableExtensions: true, interactive: true } },
    };
    expect(resolvePiExtensionSettings(config, 'implement')).toEqual({
      enableExtensions: false,
      interactive: false,
      extensionFlags: undefined,
    });
    expect(resolvePiExtensionSettings(config, 'plan')).toEqual({
      enableExtensions: true,
      interactive: true,
      extensionFlags: undefined,
    });
  });

  // ─── Node-YAML override layer (portable pi: block, #2133) ───────────────

  test('node-YAML pi wins over the config nodes.<id> map', () => {
    // config map says implement is UI-on with plan: true; the portable pi:
    // block (3rd arg) overrides it to headless with plan: false.
    expect(
      resolvePiExtensionSettings(
        {
          extensionFlags: { plan: true },
          nodes: { implement: { interactive: true, extensionFlags: { plan: true } } },
        },
        'implement',
        { interactive: false, extensionFlags: { plan: false } }
      )
    ).toEqual({
      enableExtensions: true,
      interactive: false,
      extensionFlags: { plan: false },
    });
  });

  test('node-YAML pi applies even with no config nodes.<id> entry', () => {
    expect(
      resolvePiExtensionSettings({ extensionFlags: { plan: true } }, 'implement', {
        interactive: false,
        extensionFlags: { plan: false },
      })
    ).toEqual({
      enableExtensions: true,
      interactive: false,
      extensionFlags: { plan: false },
    });
  });

  test('extensionFlags shallow-merge across all three layers, node-YAML winning per key', () => {
    expect(
      resolvePiExtensionSettings(
        {
          extensionFlags: { plan: true, 'plan-file': 'BASE.md', shared: 'base' },
          nodes: {
            implement: { extensionFlags: { plan: false, 'plan-file': 'CFG.md', shared: 'cfg' } },
          },
        },
        'implement',
        { extensionFlags: { shared: 'yaml' } }
      ).extensionFlags
    ).toEqual({ plan: false, 'plan-file': 'CFG.md', shared: 'yaml' });
  });

  test('node-YAML enableExtensions: false clamps interactive and beats a config nodes re-enable', () => {
    expect(
      resolvePiExtensionSettings(
        {
          interactive: true,
          nodes: { implement: { enableExtensions: true, interactive: true } },
        },
        'implement',
        { enableExtensions: false }
      )
    ).toEqual({
      enableExtensions: false,
      interactive: false,
      extensionFlags: undefined,
    });
  });

  test('a partial node-YAML override falls through to the config map for unset fields', () => {
    // pi: sets only interactive; enableExtensions/flags still come from the config map + base.
    expect(
      resolvePiExtensionSettings(
        {
          extensionFlags: { plan: true },
          nodes: { implement: { extensionFlags: { plan: false } } },
        },
        'implement',
        { interactive: false }
      )
    ).toEqual({
      enableExtensions: true,
      interactive: false,
      extensionFlags: { plan: false },
    });
  });
});

test('snapshot scope validates portable settings and excludes process environment and concurrency', () => {
  const raw = {
    model: 'openai/gpt',
    env: { API_KEY: 'secret' },
    maxConcurrent: 3,
    enableExtensions: false,
  };
  expect(parseRegisteredPiConfig(raw, 'snapshot')).toEqual({
    model: 'openai/gpt',
    enableExtensions: false,
  });
  expect(() => parseRegisteredPiConfig({ env: { API_KEY: 1 } }, 'snapshot')).toThrow();
  expect(() => parseRegisteredPiConfig({ model: 'missing-vendor' }, 'snapshot')).toThrow();
});
