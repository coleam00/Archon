// @archon-test-isolated
import { describe, test, expect } from 'bun:test';

describe('resource start resource names', () => {
  test('the provider admission namespace is reserved', async () => {
    const {
      PROVIDER_RESOURCE_PREFIX,
      resourceStartIntentSchema,
      resourceStartBindingIntentSchema,
    } = await import('./schemas/resource-start');
    const reserved = `${PROVIDER_RESOURCE_PREFIX}claude`;
    for (const schema of [
      resourceStartIntentSchema.shape.resource,
      resourceStartBindingIntentSchema.shape.resource,
    ]) {
      expect(schema.safeParse(reserved).success).toBe(false);
      expect(schema.safeParse('deploy-lane').success).toBe(true);
    }
  });
});

import { z } from 'zod';
import {
  ADMISSION_CHECKOUT_GUARD_METADATA_KEY,
  AdmissionMetadataError,
  preparedWorkflowLaunchSchema,
  readAdmissionCheckoutGuard,
  type RunStartOrigin,
} from './schemas/resource-start';
import { startCauseText, startOriginText } from './schemas/start-origin-text';
import { START_PROVIDERS_METADATA_KEY, readStartProviders } from './schemas/prepared-launch';
import { jsonValueSchema } from './output-ref';
import { launchCheckout, pathCheckout } from './checkout-keys';

describe('prepared checkout guard declaration', () => {
  const launch = {
    version: 2,
    run: {
      id: crypto.randomUUID(),
      workflow_name: 'test',
      codebase_id: 'codebase',
      user_message: '',
      metadata: { source: { anchor: 'saved' }, inputs: { name: 'value' } },
    },
    execution: { cwd: '/project', conversationId: 'conversation', isolation: { kind: 'in-place' } },
  };
  for (const value of [true, false, undefined, null, 'false', 0]) {
    test(`reads ${String(value)} without weakening legacy declarations`, () => {
      const prepared = preparedWorkflowLaunchSchema.parse({
        ...launch,
        run: {
          ...launch.run,
          metadata: {
            ...launch.run.metadata,
            ...(value === undefined ? {} : { [ADMISSION_CHECKOUT_GUARD_METADATA_KEY]: value }),
          },
        },
      });
      if (typeof value !== 'boolean' && value !== undefined)
        expect(() => readAdmissionCheckoutGuard(prepared)).toThrow('expected a boolean');
      else expect(readAdmissionCheckoutGuard(prepared)).toBe(value ?? true);
    });
  }
  test('reads the providers a start records; none when it records none', () => {
    const withProviders = (value: unknown) =>
      preparedWorkflowLaunchSchema.parse({
        ...launch,
        run: {
          ...launch.run,
          metadata: {
            ...launch.run.metadata,
            ...(value === undefined ? {} : { [START_PROVIDERS_METADATA_KEY]: value }),
          },
        },
      });
    expect(readStartProviders(withProviders(undefined))).toEqual([]);
    expect(readStartProviders(withProviders(['claude', 'codex']))).toEqual(['claude', 'codex']);
    for (const malformed of ['claude', [''], [1], null])
      expect(() => readStartProviders(withProviders(malformed))).toThrow(AdmissionMetadataError);
  });
  test('upgrades shipped v1 and v2 launches without rewriting their metadata', () => {
    for (const stored of [
      launch,
      {
        ...launch,
        version: 1,
        run: {
          ...launch.run,
          conversation_id: 'conversation',
          user_id: 'operator',
        },
      },
    ]) {
      const prepared = preparedWorkflowLaunchSchema.parse(stored);
      expect(readAdmissionCheckoutGuard(prepared)).toBe(true);
      expect(prepared.run.metadata).toEqual(launch.run.metadata);
    }
  });
  // Historical reader fixture: changing this would stop proving rollback compatibility.
  const shippedV2 = z
    .object({
      version: z.literal(2),
      run: z
        .object({
          id: z.string().uuid(),
          workflow_name: z.string().min(1),
          codebase_id: z.string().min(1),
          user_message: z.string(),
          metadata: z.record(z.string(), jsonValueSchema),
          working_path: z.string().min(1).optional(),
          origin: z
            .object({
              conversationId: z.string().optional(),
              parentConversationId: z.string().optional(),
              userId: z.string().optional(),
            })
            .strict()
            .optional(),
        })
        .strict(),
      execution: z
        .object({
          cwd: z.string().min(1),
          conversationId: z.string().min(1),
          isolation: z.discriminatedUnion('kind', [
            z.object({ kind: z.literal('in-place') }).strict(),
            z
              .object({
                kind: z.literal('worktree'),
                branch: z.string().min(1).optional(),
                fromBranch: z.string().min(1).optional(),
                baseOverride: z.string().min(1).optional(),
              })
              .strict(),
          ]),
        })
        .strict(),
    })
    .strict();

  test('the shipped strict v2 envelope accepts and preserves the additive metadata key', () => {
    const current = preparedWorkflowLaunchSchema.parse({
      ...launch,
      run: {
        ...launch.run,
        metadata: { ...launch.run.metadata, [ADMISSION_CHECKOUT_GUARD_METADATA_KEY]: false },
      },
    });
    expect(current).toEqual(shippedV2.parse(current));
  });
  test('a container lane is its own kind, which the shipped reader refuses rather than running it in place', () => {
    const container = {
      ...launch,
      execution: { ...launch.execution, isolation: { kind: 'container' } },
    };
    const prepared = preparedWorkflowLaunchSchema.parse(container);
    expect(prepared.execution.isolation).toEqual({ kind: 'container' });
    expect(launchCheckout(prepared)).toBe(pathCheckout('/project'));
    expect(shippedV2.safeParse(container).success).toBe(false);
    expect(
      preparedWorkflowLaunchSchema.safeParse({
        ...container,
        execution: { ...container.execution, isolation: { kind: 'container', branch: 'b' } },
      }).success
    ).toBe(false);
  });
});

describe('resource start receipt origin in run metadata', () => {
  test('a written origin reads back its receipt; a malformed one reads as no receipt', async () => {
    const { RESOURCE_START_METADATA_KEY, readResourceStartReceiptId } = await import(
      './schemas/resource-start'
    );
    const receiptId = '0b6f3c1e-4a5d-4f6e-9a7b-1c2d3e4f5a6b';
    const read = (origin: unknown): string | undefined =>
      readResourceStartReceiptId({ [RESOURCE_START_METADATA_KEY]: origin });

    expect(read({ receiptId, bindingId: 'deploy' })).toBe(receiptId);
    expect(readResourceStartReceiptId(undefined)).toBeUndefined();
    for (const malformed of [
      null,
      'text',
      [receiptId],
      { bindingId: 'deploy' },
      { receiptId: 7, bindingId: 'deploy' },
      { receiptId: 'not-a-uuid', bindingId: 'deploy' },
    ])
      expect(read(malformed)).toBeUndefined();
  });
});

describe('persisted records a newer binary may have written', () => {
  test('read with a field this binary does not know; a missing field still refuses', async () => {
    const {
      CHECKOUT_HANDOFF_METADATA_KEY,
      readAsksCheckout,
      readCheckoutHandoff,
      readResourceStartOrigin,
    } = await import('./schemas/resource-start');
    const { readOwnedWorktree } = await import('./schemas/run-metadata');
    const uuid = '0b6f3c1e-4a5d-4f6e-9a7b-1c2d3e4f5a6b';
    const handoff = { runId: 'run', branch: 'main', commit: 'a'.repeat(40) };
    const later = { later: 1 };
    const handoffMetadata = { ...handoff, lane: 'continue' as const };
    const run = (value: unknown) => ({
      id: 'run',
      metadata: { [CHECKOUT_HANDOFF_METADATA_KEY]: value },
    });

    expect(readCheckoutHandoff(run({ ...handoffMetadata, ...later }))).toEqual(handoffMetadata);
    expect(
      readAsksCheckout({
        id: 'run',
        metadata: {
          asks_checkout: { handoff: { ...handoff, ...later }, worktree: '/w', ...later },
        },
      })
    ).toEqual({ handoff, worktree: '/w' });
    expect(
      readResourceStartOrigin({ resource_start: { receiptId: uuid, bindingId: 'b', ...later } })
    ).toEqual({
      receiptId: uuid,
      bindingId: 'b',
    });
    expect(
      readOwnedWorktree({ owned_worktree: { envId: 'e', creationId: uuid, ...later } })
    ).toEqual({
      envId: 'e',
      creationId: uuid,
    });

    const { commit: _, ...missingCommit } = handoffMetadata;
    expect(() => readCheckoutHandoff(run(missingCommit))).toThrow(
      `invalid ${CHECKOUT_HANDOFF_METADATA_KEY}`
    );
  });

  test('a record that mixes two variants is wrong, not newer', async () => {
    const { readAsksCheckout } = await import('./schemas/resource-start');
    const handoff = { runId: 'run', branch: 'main', commit: 'a'.repeat(40) };
    expect(
      readAsksCheckout({
        id: 'run',
        metadata: { asks_checkout: { handoff, worktree: '/w', refused: 'gone' } },
      })
    ).toEqual({ refused: 'gone' });
    // A refusal key with no valid reason is an invalid record, never the hand-off beside it.
    for (const refused of ['', null, false])
      expect(
        readAsksCheckout({
          id: 'run',
          metadata: { asks_checkout: { handoff, worktree: '/w', refused } },
        })
      ).toEqual({ refused: "run 'run' has an invalid recorded asks_checkout" });
    const launch = (isolation: object) => ({
      version: 2,
      run: {
        id: crypto.randomUUID(),
        workflow_name: 'w',
        codebase_id: 'c',
        user_message: '',
        metadata: {},
      },
      execution: { cwd: '/project', conversationId: 'conversation', isolation },
    });
    expect(preparedWorkflowLaunchSchema.safeParse(launch({ kind: 'in-place' })).success).toBe(true);
    for (const worktreeOnly of [{ branch: 'feature' }, { landing: 'feat/order' }])
      expect(
        preparedWorkflowLaunchSchema.safeParse(launch({ kind: 'in-place', ...worktreeOnly }))
          .success
      ).toBe(false);
  });
});

describe('item mapping', () => {
  test('makes a key of text or a number and refuses any other value, naming the field', async () => {
    const { mappedItemKey } = await import('./schemas/resource-start');
    const mapping = { field: 'number', prefix: 'issue-' };
    expect(mappedItemKey(mapping, 42)).toEqual({ ok: true, key: 'issue-42' });
    expect(mappedItemKey({ field: 'id' }, 'abc')).toEqual({ ok: true, key: 'abc' });
    for (const [value, problem, reason] of [
      [undefined, 'missing', "field 'number' is missing"],
      ['', 'unusable', "field 'number' is empty"],
      [true, 'unusable', "field 'number' is not text or a number"],
      ['x'.repeat(200), 'unusable', "field 'number' makes an item key longer than 200 characters"],
    ] as const)
      expect(mappedItemKey(mapping, value)).toEqual({ ok: false, problem, reason });
  });

  test("a run-ended or asks-settled file reads the item's answers; a linked one is refused", async () => {
    const { triggerConfigSchema } = await import('./schemas/resource-start');
    const file = (on: unknown) => ({
      version: 1,
      sourceInstanceId: 'source',
      binding: {
        bindingId: 'b',
        bindingRevision: null,
        hostId: 'h',
        runAsUserId: 'u',
        resource: 'r',
        overlap: 'queue',
        launch: { cwd: '/repo', workflowName: 'w', inputs: {}, isolation: { kind: 'default' } },
      },
      on,
    });
    const inputs = { decided: { item: 'answers' } };
    const runEnded = { workflowName: 'plan', outcome: 'done', inputs };
    for (const on of [
      { runEnded },
      { asksSettled: { workflowName: 'plan', settled: 'answered', inputs } },
    ])
      expect(triggerConfigSchema.safeParse(file(on)).success).toBe(true);
    const linked = triggerConfigSchema.safeParse(
      file({ runEnded: { ...runEnded, linked: { kind: 'part_of', holder: 'to' } } })
    );
    expect(linked.error?.issues.map(issue => issue.message)).toEqual([
      "A linked start is on a holder item, so it cannot read the item's answers; read them in the started stage",
    ]);
  });

  test('a clock names times, days and a zone, and stands with no other form or item', async () => {
    const { triggerConfigSchema } = await import('./schemas/resource-start');
    const eight = { at: '08:00', days: 'weekdays', timeZone: 'Europe/Stockholm' };
    const problems = (clock: unknown, beside: object = {}) =>
      triggerConfigSchema
        .safeParse({
          version: 1,
          sourceInstanceId: 'source',
          binding: {
            bindingId: 'b',
            bindingRevision: null,
            hostId: 'h',
            runAsUserId: 'u',
            resource: 'r',
            overlap: 'queue',
            launch: { cwd: '/repo', workflowName: 'w', inputs: {}, isolation: { kind: 'default' } },
          },
          clock,
          ...beside,
        })
        .error?.issues.map(({ path }) => path.join('.')) ?? [];
    for (const clock of [
      eight,
      { ...eight, at: ['07:00', '13:30'], days: ['monday', 'friday'], input: 'scheduled_for' },
      { ...eight, days: { monthDay: 28 } },
      { ...eight, days: { monthDay: 'last' }, timeZone: 'UTC' },
    ])
      expect(problems(clock)).toEqual([]);
    for (const at of ['8:00', '24:00', '08:60', [], ['08:00', '08:00'], 8])
      expect(problems({ ...eight, at })).toEqual(['clock.at']);
    for (const days of ['mondays', [], ['monday', 'monday'], { monthDay: 29 }, { month_day: 1 }])
      expect(problems({ ...eight, days })[0]).toStartWith('clock.days');
    for (const timeZone of ['+01:00', 'Europe/Nowhere', ''])
      expect(problems({ ...eight, timeZone })).toEqual(['clock.timeZone']);
    expect(problems({ ...eight, limit: 1 })).toEqual(['clock']);
    expect(problems(eight, { schedule: { intervalSeconds: 60, runAtLoad: false } })).toEqual([
      'schedule',
    ]);
    expect(problems(eight, { on: { runFailed: { workflowName: 'w' } } })).toEqual(['on']);
    expect(problems(eight, { item: { field: 'number' } })).toEqual(['item']);
  });

  test("what the install chose wins over the file's clock, field by field", async () => {
    const { triggerConfigSchema } = await import('./schemas/resource-start');
    const read = (start: object) =>
      triggerConfigSchema.safeParse({
        version: 1,
        sourceInstanceId: 'source',
        binding: {
          bindingId: 'b',
          bindingRevision: null,
          hostId: 'h',
          runAsUserId: 'u',
          resource: 'r',
          overlap: 'queue',
          launch: { cwd: '/repo', workflowName: 'w', inputs: {}, isolation: { kind: 'default' } },
        },
        ...start,
      });
    const clock = { at: '08:00', days: 'weekdays', input: 'scheduled_for' };
    const settings = { at: '07:30', timeZone: 'Europe/Stockholm' };
    const { data } = read({ clock, settings });
    expect(data?.clock).toEqual({ ...clock, ...settings, days: 'weekdays' });
    expect(data).not.toHaveProperty('settings');

    const problems = (start: object) =>
      read(start).error?.issues.map(({ path }) => path.join('.')) ?? [];
    expect(problems({ clock })).toEqual(['clock.timeZone']);
    expect(problems({ settings })).toEqual(['settings']);
    expect(problems({ clock, settings: { ...settings, input: 'other' } })).toEqual(['settings']);
  });

  test('attention names its gap, and stands with no other form or item', async () => {
    const { triggerConfigSchema } = await import('./schemas/resource-start');
    const problems = (attention: unknown, beside: object = {}) =>
      triggerConfigSchema
        .safeParse({
          version: 1,
          sourceInstanceId: 'source',
          binding: {
            bindingId: 'b',
            bindingRevision: null,
            hostId: 'h',
            runAsUserId: 'u',
            resource: 'r',
            overlap: 'queue',
            launch: { cwd: '/repo', workflowName: 'w', inputs: {}, isolation: { kind: 'default' } },
          },
          attention,
          ...beside,
        })
        .error?.issues.map(({ path }) => path.join('.')) ?? [];
    const hourly = { minIntervalSeconds: 3600 };
    expect(problems(hourly)).toEqual([]);
    expect(problems({ ...hourly, input: 'changes' })).toEqual([]);
    for (const gap of [{}, { minIntervalSeconds: 0 }, { minIntervalSeconds: '60' }])
      expect(problems(gap)).toEqual(['attention.minIntervalSeconds']);
    const clock = { at: '08:00', days: 'daily', timeZone: 'UTC' };
    expect(problems(hourly, { clock })).toEqual(['attention']);
    const schedule = { intervalSeconds: 60, runAtLoad: false };
    expect(problems(hourly, { schedule })).toEqual(['schedule']);
    expect(problems(hourly, { on: { runFailed: { workflowName: 'w' } } })).toEqual(['on']);
    expect(problems(hourly, { item: { field: 'number' } })).toEqual(['item']);
  });

  test('a run-failed file reads what a failed run has, and on holds exactly one form', async () => {
    const { triggerConfigSchema } = await import('./schemas/resource-start');
    const file = (on: unknown) =>
      triggerConfigSchema.safeParse({
        version: 1,
        sourceInstanceId: 'source',
        binding: {
          bindingId: 'b',
          bindingRevision: null,
          hostId: 'h',
          runAsUserId: 'u',
          resource: 'r',
          overlap: 'queue',
          launch: { cwd: '/repo', workflowName: 'w', inputs: {}, isolation: { kind: 'default' } },
        },
        on,
      });
    const inputs = {
      plan: { input: 'plan' },
      issue: { item: 'key' },
      decided: { item: 'answers' },
    };
    const runFailed = { workflowName: 'build', inputs, checkout: 'ended-run' };
    expect(file({ runFailed }).success).toBe(true);
    // A failed run has no result to read.
    expect(
      file({ runFailed: { workflowName: 'build', inputs: { plan: { result: '/p' } } } }).success
    ).toBe(false);
    expect(
      file({ runFailed, runEnded: { workflowName: 'build', outcome: 'done' } }).error?.issues.map(
        issue => issue.message
      )
    ).toEqual(['on has exactly one of runEnded, runFailed or asksSettled']);
  });

  test('a trigger file reads a linked entry only beside linked.items', async () => {
    const { triggerConfigSchema } = await import('./schemas/resource-start');
    const file = (linked: unknown) => ({
      version: 1,
      sourceInstanceId: 'source',
      binding: {
        bindingId: 'b',
        bindingRevision: null,
        hostId: 'h',
        runAsUserId: 'u',
        resource: 'r',
        overlap: 'queue',
        launch: { cwd: '/repo', workflowName: 'w', inputs: {}, isolation: { kind: 'default' } },
      },
      on: {
        runEnded: {
          workflowName: 'split',
          outcome: 'split',
          linked,
          inputs: { brief: { entry: '/brief' } },
        },
      },
    });
    const named = { kind: 'part_of', holder: 'from', items: '/start' };
    expect(triggerConfigSchema.safeParse(file(named)).success).toBe(true);
    const unnamed = triggerConfigSchema.safeParse(file({ kind: 'part_of', holder: 'from' }));
    expect(unnamed.error?.issues.map(issue => issue.message)).toEqual([
      'An input reads { entry }, but only a linked start with linked.items has an entry per started item',
    ]);
  });

  test('a trigger file maps an item only when fire-only', async () => {
    const { triggerConfigSchema } = await import('./schemas/resource-start');
    const fireOnly = {
      version: 1,
      sourceInstanceId: 'source',
      binding: {
        bindingId: 'b',
        bindingRevision: null,
        hostId: 'h',
        runAsUserId: 'u',
        resource: 'r',
        overlap: 'queue',
        launch: { cwd: '/repo', workflowName: 'w', inputs: {}, isolation: { kind: 'default' } },
      },
      item: { field: 'number' },
    };
    expect(triggerConfigSchema.safeParse(fireOnly).success).toBe(true);
    const timer = triggerConfigSchema.safeParse({
      ...fireOnly,
      schedule: { intervalSeconds: 60, runAtLoad: false },
    });
    expect(timer.error?.issues.map(issue => issue.message)).toEqual([
      'A timer binding maps no item: a tick is about no item',
    ]);
    // `order` needs `item`, so the file it is on is fire-only too.
    const order = { kind: 'issue', item: { field: 'subject.number' } };
    expect(triggerConfigSchema.safeParse({ ...fireOnly, order }).success).toBe(true);
    const { item: _item, ...unmapped } = fireOnly;
    for (const start of [
      { ...fireOnly, schedule: { intervalSeconds: 60, runAtLoad: false } },
      { ...unmapped, schedule: { intervalSeconds: 60, runAtLoad: false } },
      { ...unmapped, on: { runEnded: { workflowName: 'w', outcome: 'done' } } },
    ])
      expect(triggerConfigSchema.safeParse({ ...start, order }).success).toBe(false);
  });

  test('an order fills the inputs a fire by hand gives, all as text', async () => {
    const { orderEntrySchema, orderInputs } = await import('./schemas/order-entry');
    const order = orderEntrySchema.parse({
      kind: 'pr',
      item: { field: 'subject.number', prefix: 'change-' },
      inputs: { link: { event: 'subject.url' }, number: { event: 'subject.number' } },
      accepts: ['note'],
    });
    const binding = { order, item: { field: 'ref' } };
    const subject = { kind: 'pr' as const, number: 12, url: 'https://git.example.com/a/b/pull/12' };
    expect(orderInputs(binding, subject, { note: 'n' })).toEqual({
      ok: true,
      inputs: { note: 'n', ref: 'change-12', link: subject.url, number: '12' },
    });
    // What the subject fills is not the operator's to give.
    expect(orderInputs(binding, subject, { ref: 'mine', note: 'n' })).toEqual({
      ok: false,
      undeclared: ['ref'],
    });
  });
});

describe('a fire’s own choices for its starts', () => {
  test('a config path and model rebindings are the only things it may hold', async () => {
    const { startOverridesSchema } = await import('./schemas/start-overrides');
    expect(
      startOverridesSchema.safeParse({
        config: { path: '/srv/archon/one-off.yaml' },
        models: { tiers: { large: 'pi/sonnet' }, aliases: { '@reviewer': 'pi/haiku' } },
      }).success
    ).toBe(true);
    // Either half alone, and models alone with no tier.
    expect(startOverridesSchema.safeParse({ config: { path: '/cfg.yaml' } }).success).toBe(true);
    expect(startOverridesSchema.safeParse({ models: { aliases: { '@a': 'pi/x' } } }).success).toBe(
      true
    );
    // A resolved profile is not what a start stores: the specs stay raw until preparation.
    expect(
      startOverridesSchema.safeParse({ models: { tiers: { large: { provider: 'pi' } } } }).success
    ).toBe(false);
    expect(startOverridesSchema.safeParse({ config: {} }).success).toBe(false);
    expect(startOverridesSchema.safeParse({ config: '/cfg.yaml' }).success).toBe(false);
  });

  test('a stored shape drops a key it does not know, so an older reader still parses it', async () => {
    const { startOverridesSchema } = await import('./schemas/start-overrides');
    const { runModelOverridesSchema } = await import('./schemas/model-binding');
    // More than one binary reads these: a later release may add a key, and this one must
    // still prepare and inspect the start rather than refuse it.
    expect(
      startOverridesSchema.parse({
        config: { path: '/cfg.yaml', profile: 'large' },
        env: { A: '1' },
      })
    ).toEqual({ config: { path: '/cfg.yaml' } });
    expect(
      runModelOverridesSchema.parse({ tiers: { large: 'pi/sonnet' }, reasoning: 'high' })
    ).toEqual({ tiers: { large: 'pi/sonnet' } });
  });

  test('a binding carries them beside the intent fields a store keeps apart', async () => {
    const { resourceStartBindingIntentSchema } = await import('./schemas/resource-start');
    const intent = {
      bindingId: 'b',
      bindingRevision: null,
      hostId: 'h',
      runAsUserId: 'u',
      resource: 'r',
      overlap: 'queue',
      launch: { cwd: '/repo', workflowName: 'w', inputs: {}, isolation: { kind: 'default' } },
      startOverrides: { models: { tiers: { small: 'pi/haiku' } } },
    };
    expect(resourceStartBindingIntentSchema.safeParse(intent).success).toBe(true);
    expect(
      resourceStartBindingIntentSchema.safeParse({ ...intent, startOverrides: { config: {} } })
        .success
    ).toBe(false);
  });
});

describe('a binding file cannot choose its starts’ config', () => {
  test('a trigger file that carries startOverrides is refused', async () => {
    const { triggerConfigSchema } = await import('./schemas/resource-start');
    const file = {
      version: 1,
      sourceInstanceId: 'source',
      binding: {
        bindingId: 'b',
        bindingRevision: null,
        hostId: 'h',
        runAsUserId: 'u',
        resource: 'r',
        overlap: 'queue',
        launch: { cwd: '/repo', workflowName: 'w', inputs: {}, isolation: { kind: 'default' } },
      },
    };
    expect(triggerConfigSchema.safeParse(file).success).toBe(true);
    expect(
      triggerConfigSchema.safeParse({
        ...file,
        binding: { ...file.binding, startOverrides: { config: { path: '/cfg.yaml' } } },
      }).success
    ).toBe(false);
  });
});

describe('why a binding started a run, in words', () => {
  const run = '1a2b3c4d-5e6f-7a8b-9c0d-1e2f3a4b5c6d';

  test('every cause kind is worded, with the run cut to 8 characters', () => {
    const cases: [RunStartOrigin['cause'], string][] = [
      [null, 'binding b'],
      [
        { kind: 'run_ended', runId: run, sourceInstanceId: 'b' },
        'binding b · after run 1a2b3c4d ended',
      ],
      [
        { kind: 'run_failed', runId: run, sourceInstanceId: 'b' },
        'binding b · after run 1a2b3c4d failed',
      ],
      [{ kind: 'asks_settled', runId: run }, 'binding b · after the asks of run 1a2b3c4d settled'],
      [{ kind: 'run_fired', runId: run, node: null }, 'binding b · fired by run 1a2b3c4d'],
      [
        { kind: 'run_fired', runId: run, node: 'plan.fire' },
        'binding b · fired by run 1a2b3c4d (plan.fire)',
      ],
      [
        { kind: 'receipt', receiptId: 'r', sourceInstanceId: 'cron-nightly' },
        'binding b · trigger cron-nightly',
      ],
      [
        { kind: 'timer', receiptId: 'r', sourceInstanceId: 'cron-nightly' },
        'binding b · by its timer',
      ],
      // A trigger named like its binding (pack-generated files) is not repeated.
      [{ kind: 'receipt', receiptId: 'r', sourceInstanceId: 'b' }, 'binding b'],
    ];
    for (const [cause, text] of cases)
      expect(startOriginText({ bindingId: 'b', cause })).toBe(text);
  });

  test('a cause alone carries no binding', () => {
    expect(startCauseText({ kind: 'run_ended', runId: run, sourceInstanceId: 'b' })).toBe(
      'after run 1a2b3c4d ended'
    );
  });
});
