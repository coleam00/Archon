import { describe, expect, test } from 'bun:test';

import { InvalidProviderRunConfigError } from '@archon/provider-contract';
import {
  parsePiConfig,
  parsePiConfigStrict,
  PI_SHELL_TIMEOUT_MAX_MS,
  resolvePiExtensionSettings,
} from './config';

describe('parsePiConfig', () => {
  test('parses valid model string', () => {
    expect(parsePiConfig({ model: 'google/gemini-2.5-pro' })).toEqual({
      model: 'google/gemini-2.5-pro',
    });
  });

  test('drops invalid model type silently', () => {
    expect(parsePiConfig({ model: 123 })).toEqual({});
  });

  test('ignores unknown keys', () => {
    expect(parsePiConfig({ futureField: 'x', model: 'google/gemini-2.5-pro' })).toEqual({
      model: 'google/gemini-2.5-pro',
    });
  });

  test('returns empty object for empty input', () => {
    expect(parsePiConfig({})).toEqual({});
  });

  test('parses enableExtensions: true', () => {
    expect(parsePiConfig({ enableExtensions: true })).toEqual({
      enableExtensions: true,
    });
  });

  test('parses enableExtensions: false', () => {
    expect(parsePiConfig({ enableExtensions: false })).toEqual({
      enableExtensions: false,
    });
  });

  test('drops non-boolean enableExtensions silently', () => {
    expect(parsePiConfig({ enableExtensions: 'yes' })).toEqual({});
    expect(parsePiConfig({ enableExtensions: 1 })).toEqual({});
    expect(parsePiConfig({ enableExtensions: null })).toEqual({});
  });

  test('parses interactive: true', () => {
    expect(parsePiConfig({ interactive: true })).toEqual({ interactive: true });
  });

  test('parses interactive: false', () => {
    expect(parsePiConfig({ interactive: false })).toEqual({ interactive: false });
  });

  test('drops non-boolean interactive silently', () => {
    expect(parsePiConfig({ interactive: 'yes' })).toEqual({});
    expect(parsePiConfig({ interactive: 1 })).toEqual({});
    expect(parsePiConfig({ interactive: null })).toEqual({});
  });

  test('parses extensionFlags with boolean and string values', () => {
    expect(parsePiConfig({ extensionFlags: { plan: true, profile: 'Default' } })).toEqual({
      extensionFlags: { plan: true, profile: 'Default' },
    });
  });

  test('drops non-boolean/string extensionFlags values silently', () => {
    expect(
      parsePiConfig({
        extensionFlags: { plan: true, bogus: 42, nested: { x: 1 }, nullish: null },
      })
    ).toEqual({ extensionFlags: { plan: true } });
  });

  test('drops non-object extensionFlags silently', () => {
    expect(parsePiConfig({ extensionFlags: 'plan=true' })).toEqual({});
    expect(parsePiConfig({ extensionFlags: ['plan', 'true'] })).toEqual({});
    expect(parsePiConfig({ extensionFlags: null })).toEqual({});
  });

  test('parses env with string values', () => {
    expect(parsePiConfig({ env: { PLANNOTATOR_REMOTE: '1', FOO: 'bar' } })).toEqual({
      env: { PLANNOTATOR_REMOTE: '1', FOO: 'bar' },
    });
  });

  test('drops non-string env values silently', () => {
    expect(
      parsePiConfig({ env: { GOOD: 'yes', BOOL: true, NUM: 42, NESTED: { x: 1 }, NULLISH: null } })
    ).toEqual({ env: { GOOD: 'yes' } });
  });

  test('drops non-object env silently', () => {
    expect(parsePiConfig({ env: 'PLANNOTATOR_REMOTE=1' })).toEqual({});
    expect(parsePiConfig({ env: ['A=1'] })).toEqual({});
    expect(parsePiConfig({ env: null })).toEqual({});
  });

  test('parses maxConcurrent as positive integer', () => {
    expect(parsePiConfig({ maxConcurrent: 4 })).toEqual({ maxConcurrent: 4 });
    expect(parsePiConfig({ maxConcurrent: 1 })).toEqual({ maxConcurrent: 1 });
  });

  test('drops invalid maxConcurrent values silently', () => {
    expect(parsePiConfig({ maxConcurrent: 0 })).toEqual({});
    expect(parsePiConfig({ maxConcurrent: -1 })).toEqual({});
    expect(parsePiConfig({ maxConcurrent: 1.5 })).toEqual({});
    expect(parsePiConfig({ maxConcurrent: 'four' })).toEqual({});
    expect(parsePiConfig({ maxConcurrent: null })).toEqual({});
  });

  test('parses shellTimeoutMs as a positive integer of milliseconds', () => {
    expect(parsePiConfig({ shellTimeoutMs: 1_800_000 })).toEqual({ shellTimeoutMs: 1_800_000 });
  });

  test('drops invalid shellTimeoutMs values silently', () => {
    expect(parsePiConfig({ shellTimeoutMs: 0 })).toEqual({});
    expect(parsePiConfig({ shellTimeoutMs: -1 })).toEqual({});
    expect(parsePiConfig({ shellTimeoutMs: 1.5 })).toEqual({});
    expect(parsePiConfig({ shellTimeoutMs: '30m' })).toEqual({});
    expect(parsePiConfig({ shellTimeoutMs: null })).toEqual({});
  });

  test('refuses a shellTimeoutMs Pi would reject, keeping the largest it accepts', () => {
    // Above Pi's bound every command fails before it spawns, so a config the SDK cannot honour
    // is refused where it is written instead of at the first node that runs a shell command.
    expect(parsePiConfig({ shellTimeoutMs: PI_SHELL_TIMEOUT_MAX_MS })).toEqual({
      shellTimeoutMs: PI_SHELL_TIMEOUT_MAX_MS,
    });
    expect(parsePiConfig({ shellTimeoutMs: PI_SHELL_TIMEOUT_MAX_MS + 1 })).toEqual({});
  });

  test('parses nodes with per-node overrides', () => {
    expect(
      parsePiConfig({
        extensionFlags: { plan: true },
        nodes: {
          implement: { interactive: false, extensionFlags: { plan: false } },
          plan: { enableExtensions: true },
        },
      })
    ).toEqual({
      extensionFlags: { plan: true },
      nodes: {
        implement: { interactive: false, extensionFlags: { plan: false } },
        plan: { enableExtensions: true },
      },
    });
  });

  test('drops invalid fields inside a node override silently', () => {
    expect(
      parsePiConfig({
        nodes: {
          implement: {
            interactive: 'no',
            enableExtensions: 1,
            extensionFlags: { plan: false, bogus: 42 },
          },
        },
      })
    ).toEqual({ nodes: { implement: { extensionFlags: { plan: false } } } });
  });

  test('drops invalid node fields and non-object node entries', () => {
    expect(
      parsePiConfig({
        nodes: {
          empty: {},
          allInvalid: { interactive: 'yes' },
          notAnObject: 'implement',
          arr: [1],
          nullish: null,
        },
      })
    ).toEqual({ nodes: { empty: {}, allInvalid: {} } });
  });

  test('drops non-object nodes silently', () => {
    expect(parsePiConfig({ nodes: 'implement' })).toEqual({});
    expect(parsePiConfig({ nodes: ['implement'] })).toEqual({});
    expect(parsePiConfig({ nodes: null })).toEqual({});
  });
});

describe('parsePiConfigStrict', () => {
  test('explains that invalid models need a Pi vendor prefix', () => {
    expect(() => parsePiConfigStrict({ model: 'minimax-m3' }, 'run')).toThrow(
      "expected a Pi vendor/model reference such as 'minimax/minimax-m3'"
    );
  });

  // The deadline is resolved per turn, so a run layer may set it: the run's own config reaches
  // `parsePiConfig` for every turn, while `env` and the concurrency cap stay install-wide.
  test('a run may set the shell deadline, and it is still bounded there', () => {
    expect(parsePiConfigStrict({ shellTimeoutMs: 1_800_000 }, 'run')).toEqual({
      shellTimeoutMs: 1_800_000,
    });
    try {
      parsePiConfigStrict({ shellTimeoutMs: PI_SHELL_TIMEOUT_MAX_MS + 1 }, 'run');
      throw new Error('expected a rejection');
    } catch (error) {
      expect((error as InvalidProviderRunConfigError).fieldPath).toBe('shellTimeoutMs');
    }
  });

  test.each([
    ['env', { TOKEN: 'secret' }],
    ['maxConcurrent', 2],
  ] as const)('accepts process-scoped %s from config.yaml and refuses it per run', (key, value) => {
    expect(parsePiConfigStrict({ [key]: value }, 'install')).toEqual({ [key]: value });
    expect(() => parsePiConfigStrict({ [key]: value }, 'run')).toThrow(/process/);
  });

  test.each([
    ['env', { TOKEN: 1 }, 'env.TOKEN'],
    ['maxConcurrent', 0, 'maxConcurrent'],
    ['maxConcurrent', 1.5, 'maxConcurrent'],
  ] as const)('rejects a malformed %s in config.yaml', (key, value, field) => {
    try {
      parsePiConfigStrict({ [key]: value }, 'install');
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

  test('node override turns interactive off for that node only', () => {
    const config = {
      interactive: true,
      nodes: { implement: { interactive: false } },
    };
    expect(resolvePiExtensionSettings(config, 'implement').interactive).toBe(false);
    expect(resolvePiExtensionSettings(config, 'plan').interactive).toBe(true);
  });

  test('node extensionFlags shallow-merge over base — plan: false negates base plan: true', () => {
    expect(
      resolvePiExtensionSettings(
        {
          extensionFlags: { plan: true, 'plan-file': 'PLAN.md' },
          nodes: { implement: { extensionFlags: { plan: false } } },
        },
        'implement'
      ).extensionFlags
    ).toEqual({ plan: false, 'plan-file': 'PLAN.md' });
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

  test('node interactive: true re-enables UI when base interactive is false', () => {
    const config = { interactive: false, nodes: { plan: { interactive: true } } };
    expect(resolvePiExtensionSettings(config, 'plan').interactive).toBe(true);
    expect(resolvePiExtensionSettings(config, 'implement').interactive).toBe(false);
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
          nodes: { implement: { extensionFlags: { 'plan-file': 'CFG.md', shared: 'cfg' } } },
        },
        'implement',
        { extensionFlags: { shared: 'yaml' } }
      ).extensionFlags
    ).toEqual({ plan: true, 'plan-file': 'CFG.md', shared: 'yaml' });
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
  expect(parsePiConfigStrict(raw, 'snapshot')).toEqual({
    model: 'openai/gpt',
    enableExtensions: false,
  });
  expect(() => parsePiConfigStrict({ env: { API_KEY: 1 } }, 'snapshot')).toThrow();
  expect(() => parsePiConfigStrict({ model: 'missing-vendor' }, 'snapshot')).toThrow();
});
