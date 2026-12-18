import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import type {
  ItemRunConfig,
  ItemRunConfigDegraded,
} from '@archon/workflows/schemas/item-run-config';
import type { WorkflowRunConfigInput } from '@archon/workflows/schemas/run-config';
import { sealWorkflowRunConfig, unsealWorkflowRunConfig } from '../config/run-config';
import {
  OPERATOR_START_BINDING_ID,
  type ResourceStartBindingIntent,
} from '@archon/workflows/schemas/resource-start';
import type { WorkflowRun } from '@archon/workflows/schemas/workflow-run';
import { encryptToken, getEncryptionKey } from '../utils/token-crypto';
import {
  itemStartConfig,
  startConfiguration,
  startLaunchFields,
  type ItemConfigStore,
  type StartItemPlace,
} from './start-configuration';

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
const act = { via: 'cli', by: null, byProof: null, fromRun: null } as const;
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

describe("a start's own choices at preparation", () => {
  const intent = (
    startOverrides: ResourceStartBindingIntent['startOverrides'],
    bindingId = OPERATOR_START_BINDING_ID
  ): ResourceStartBindingIntent => ({
    bindingId,
    bindingRevision: null,
    hostId: 'host-1',
    runAsUserId: 'user-1',
    resource: 'build',
    overlap: 'queue',
    launch: { cwd: '/repo', workflowName: 'build', inputs: {}, isolation: { kind: 'default' } },
    ...(startOverrides === undefined ? {} : { startOverrides }),
  });

  test("an operator start's message, continuation and conversation become the run's", () => {
    const fields = startLaunchFields(
      intent({
        message: 'fix it',
        continuation: { runId: 'run-0', mode: 'adopt' },
        conversation: 'caller-1',
      }),
      'run-1'
    );
    expect(fields).toEqual({
      run: { user_message: 'fix it', adopted_from_run_id: 'run-0' },
      metadata: { continuation: { mode: 'adopt' } },
      lane: 'continue',
      conversationId: 'caller-1',
      origin: { conversationId: 'caller-1' },
    });
  });

  test('a start without them is named by its cause, with no message', () => {
    expect(startLaunchFields(intent({}), 'run-1')).toMatchObject({
      run: { user_message: '' },
      conversationId: 'start-run-1',
      origin: {},
    });
    expect(startLaunchFields(intent(undefined, 'nightly'), 'run-1').conversationId).toBe(
      'trigger-run-1'
    );
    expect(
      startLaunchFields(intent({ restart: { runId: 'run-0' } }, 'restart'), 'run-1').conversationId
    ).toBe('restart-run-1');
  });

  test('an inline config layer is the config the start names, recorded on its item, beside its models', async () => {
    const { store, written } = storeWith(null);
    const models = { tiers: { large: 'claude/opus' } };
    const configured = await startConfiguration(
      { ...store, getWorkflowRun: async () => null },
      intent({ configLayer: { docs: { path: 'handbook' } }, models }),
      place
    );
    expect(configured.runConfig).toMatchObject({
      layer: { docsPath: 'handbook' },
      source: { kind: 'http', label: 'inline' },
    });
    expect(configured.models).toEqual(models);
    expect(written).toEqual([{ docsPath: 'handbook' }]);
  });

  test('--config-from-run reads a record with keys this binary does not know', async () => {
    const layer = {
      docsPath: 'handbook',
      workflows: { toolCallAttentionMs: 60000 },
    };
    const clean = sealWorkflowRunConfig(layer, { kind: 'cli', label: 'config.yaml' });
    const extended = {
      ...clean,
      laterEnvelope: true,
      source: { ...clean.source, laterSource: true },
      ciphertext: encryptToken(
        JSON.stringify({
          ...layer,
          laterLayerKey: true,
          workflows: { ...layer.workflows, laterPolicy: true },
        }),
        getEncryptionKey()
      ),
    };
    const run: WorkflowRun = {
      origin: {},
      id: 'r1',
      workflow_name: 'build',
      conversation_id: 'conversation-1',
      parent_conversation_id: null,
      codebase_id: null,
      status: 'running',
      outcome: null,
      completed_outcome: null,
      user_message: '',
      metadata: { run_config: extended },
      active_phase_started_at: null,
      started_at: new Date(),
      completed_at: null,
      last_activity_at: null,
      working_path: null,
      user_id: null,
      parent_run_id: null,
      adopted_from_run_id: null,
      output_root: null,
      checkout_baseline: null,
      files_retired_at: null,
      item_id: null,
    };
    const { store, written } = storeWith(null);
    const configured = await startConfiguration(
      { ...store, getWorkflowRun: async () => run },
      intent({ configFromRun: { runId: run.id } }),
      place
    );
    expect(configured.runConfig).toEqual({
      layer,
      source: { kind: 'cli', label: 'run r1 (config.yaml)' },
    });
    expect(written).toEqual([layer]);
  });
});
