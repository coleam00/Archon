import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import type {
  ItemRunConfig,
  ItemRunConfigDegraded,
} from '@archon/workflows/schemas/item-run-config';
import type { WorkflowRunConfigInput } from '@archon/workflows/schemas/run-config';
import { sealWorkflowRunConfig, unsealWorkflowRunConfig } from '../config/run-config';
import { itemStartConfig, type ItemConfigStore, type StartItemPlace } from './start-configuration';

let previousKey: string | undefined;
beforeEach(() => {
  previousKey = process.env.TOKEN_ENCRYPTION_KEY;
  process.env.TOKEN_ENCRYPTION_KEY = 'ab'.repeat(32);
});
afterEach(() => {
  if (previousKey === undefined) delete process.env.TOKEN_ENCRYPTION_KEY;
  else process.env.TOKEN_ENCRYPTION_KEY = previousKey;
});

const input = (proof: string, label: string): WorkflowRunConfigInput => ({
  layer: { envVars: { PROOF: proof } },
  source: { kind: 'cli', label },
});
const act = { via: 'cli', by: null, fromRun: null } as const;
const place: StartItemPlace = {
  projectKey: 'p',
  key: 'issue-1',
  item: { id: 'item-1', projectKey: 'p', key: 'issue-1' },
};

/** A store holding `record` on the item, and the configs written to it. */
function storeWith(record: ItemRunConfig | ItemRunConfigDegraded | null) {
  const written: WorkflowRunConfigInput['layer'][] = [];
  const store: ItemConfigStore = {
    getItemRunConfig: async () => record,
    recordItemRunConfigs: async ({ config }) => {
      written.push(unsealWorkflowRunConfig(config));
      return [];
    },
  };
  return { store, written };
}
const recordOf = (config: WorkflowRunConfigInput): ItemRunConfig => ({
  config: sealWorkflowRunConfig(config.layer, config.source),
  at: '2026-12-14T10:58:00.000Z',
  ...act,
});

describe('itemStartConfig', () => {
  test("a start naming a config runs on it over the item's, and records it", async () => {
    const { store, written } = storeWith(recordOf(input('claude', 'claude.yaml')));
    const start = await itemStartConfig(
      store,
      async () => place,
      { named: async () => input('fired', 'fired.yaml') },
      async () => act
    );
    expect(start.runConfig).toEqual(input('fired', 'fired.yaml'));
    expect(written).toEqual([]);
    await start.record?.();
    expect(written).toEqual([{ envVars: { PROOF: 'fired' } }]);
  });

  test("a start naming none runs on the item's config, labelled with the item, and records nothing", async () => {
    const { store } = storeWith(recordOf(input('claude', 'claude.yaml')));
    const start = await itemStartConfig(
      store,
      async () => place,
      { declared: async () => input('declared', 'declared.yaml') },
      async () => act
    );
    expect(start).toEqual({
      runConfig: { ...input('claude', 'item issue-1 (claude.yaml)') },
      record: undefined,
    });
  });

  test("a binding's declared config applies and is recorded only while the item records none", async () => {
    const { store, written } = storeWith(null);
    const start = await itemStartConfig(
      store,
      async () => place,
      { declared: async () => input('declared', 'declared.yaml') },
      async () => act
    );
    expect(start.runConfig).toEqual(input('declared', 'declared.yaml'));
    await start.record?.();
    expect(written).toEqual([{ envVars: { PROOF: 'declared' } }]);
  });

  test('an item whose record does not read refuses the start', async () => {
    const { store } = storeWith({
      type: 'degraded',
      reason: 'run_config_unreadable',
      itemId: 'item-1',
    });
    await expect(
      itemStartConfig(
        store,
        async () => place,
        {},
        async () => act
      )
    ).rejects.toThrow("The run config recorded on item 'issue-1' cannot be read");
  });
});
