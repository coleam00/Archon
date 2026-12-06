import { createHmac } from 'node:crypto';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, test } from 'bun:test';
import {
  createItemWaitObserver,
  loadWebhookSourcePlugins,
} from '@archon/core/workflows/source-plugins';
import { type CheckObservation, summarizeChecks } from '@archon/forge/operations';
import { removeTempTree } from '@archon/paths/test-utils';
import createGitHubWebhookSource from './source-plugin';
import { githubWebhookSourceConfigSchema } from './source-config';
import type {
  ResourceStartBindingIntent,
  SourceReceiptAcceptance,
} from '@archon/workflows/schemas/resource-start';
import type { ObservedItemWait } from '@archon/workflows/webhook-source-plugin';
import type { z } from '@hono/zod-openapi';

type GitHubTriggerConfig = z.infer<typeof githubWebhookSourceConfigSchema>;
type IntakeInput = SourceReceiptAcceptance;
type Intake = (input: IntakeInput) => Promise<{ receiptId: string; replay: boolean }>;

const secret = 'trigger-ingress-secret';
const priorSecret = process.env.ARCHON_SOURCE_PLUGIN_TEST_SECRET;
process.env.ARCHON_SOURCE_PLUGIN_TEST_SECRET = secret;
afterAll(() => {
  if (priorSecret === undefined) delete process.env.ARCHON_SOURCE_PLUGIN_TEST_SECRET;
  else process.env.ARCHON_SOURCE_PLUGIN_TEST_SECRET = priorSecret;
});

function sign(payload: string): string {
  return `sha256=${createHmac('sha256', secret).update(payload).digest('hex')}`;
}

function checkRunPayload(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    action: 'created',
    repository: { full_name: 'owner/repo' },
    sender: { id: 4242, login: 'event-author' },
    check_run: {
      id: 77,
      name: 'build',
      head_sha: 'opaque-revision-id',
      status: 'in_progress',
      conclusion: null,
      started_at: '2026-09-22T10:00:00Z',
      completed_at: null,
      pull_requests: [],
    },
    ...overrides,
  };
}

function binding(overrides: Record<string, unknown> = {}) {
  return {
    bindingId: 'check-build',
    hostId: 'workstation-1',
    runAsUserId: 'archon-operator',
    resource: 'repo:owner/repo',
    overlap: 'queue',
    launch: {
      cwd: '/srv/owner/repo',
      workflowName: 'react-to-check',
      inputs: { configured: true },
      isolation: { kind: 'default' },
    },
    selector: {
      kind: 'check.changed',
      actions: ['changed'],
      repository: { host: 'github.com', path: 'owner/repo' },
      predicates: [{ field: 'check.unit.kind', equals: 'check' }],
    },
    inputMapping: {
      repository: { source: 'field', field: 'repository.path' },
      revision: { source: 'field', field: 'check.revision' },
      checkName: { source: 'field', field: 'check.unit.name' },
      lane: { source: 'literal', value: 'ci' },
    },
    ...overrides,
  };
}

function config(bindings: unknown[] = [binding()]): GitHubTriggerConfig {
  return githubWebhookSourceConfigSchema.parse({
    version: 1,
    webhookSecretEnv: 'ARCHON_SOURCE_PLUGIN_TEST_SECRET',
    host: 'github.com',
    bindings,
  });
}

function recorder() {
  const calls: IntakeInput[] = [];
  const intake: Intake = async input => {
    calls.push(input);
    return { receiptId: input.receipt.id, replay: false };
  };
  return { calls, intake };
}

async function adapter(triggerConfig: GitHubTriggerConfig, intake: Intake) {
  const plugin = await createGitHubWebhookSource({
    sourceInstanceId: 'github-primary',
    config: triggerConfig,
  });
  return {
    async receiveWebhook(body: string, signature: string, deliveryId: string, eventName: string) {
      const result = await plugin.receive({
        body,
        headers: {
          'x-hub-signature-256': signature,
          'x-github-delivery': deliveryId,
          'x-github-event': eventName,
        },
        receivedAt: '2026-09-22T10:00:00.000Z',
      });
      if (result.status === 'rejected') return 'invalid_signature';
      await intake(result.acceptance);
      return result.acceptance.outcome === 'malformed' ? 'malformed' : 'accepted';
    },
  };
}

describe('GitHub source plugin', () => {
  test('starts every matching binding in configuration order with its own mapped inputs', async () => {
    const recorded = recorder();
    const github = await adapter(
      config([
        binding({ bindingId: 'first' }),
        binding({
          bindingId: 'second',
          capacity: 2,
          inputMapping: {
            status: { source: 'field', field: 'check.nativeState' },
            lane: { source: 'literal', value: 'follow-up' },
          },
        }),
      ]),
      recorded.intake
    );
    const payload = JSON.stringify(checkRunPayload());

    await expect(
      github.receiveWebhook(payload, sign(payload), 'delivery-two-matches', 'check_run')
    ).resolves.toBe('accepted');

    expect(recorded.calls).toHaveLength(1);
    expect(recorded.calls[0]?.bindings).toMatchObject([
      {
        bindingId: 'first',
        launch: { inputs: { configured: true, lane: 'ci' } },
        eventInputs: {
          repository: 'owner/repo',
          revision: 'opaque-revision-id',
          checkName: 'build',
        },
      },
      {
        bindingId: 'second',
        capacity: 2,
        launch: { inputs: { configured: true, lane: 'follow-up' } },
        eventInputs: { status: 'in_progress' },
      },
    ]);
    expect(recorded.calls[0]?.bindings).toHaveLength(2);
  });

  test('puts only a mapping binding on its item, and refuses one whose item field is absent', async () => {
    const recorded = recorder();
    const github = await adapter(
      config([
        binding({ bindingId: 'on-item', item: { field: 'check.unit.name', prefix: 'check-' } }),
        binding({ bindingId: 'no-item' }),
        binding({ bindingId: 'needs-result', item: { field: 'check.result' } }),
      ]),
      recorded.intake
    );
    const payload = JSON.stringify(checkRunPayload());

    await github.receiveWebhook(payload, sign(payload), 'delivery-items', 'check_run');

    const [acceptance] = recorded.calls;
    expect(acceptance?.receipt.itemKey).toBeUndefined();
    expect(acceptance?.bindings.map(b => [b.bindingId, b.itemKey])).toEqual([
      ['on-item', 'check-build'],
      ['no-item', undefined],
    ]);
    expect(acceptance?.evaluatedBindings).toEqual([
      {
        bindingId: 'needs-result',
        bindingRevision: expect.any(String),
        status: 'rejected',
        reason: "Item: field 'check.result' is missing",
      },
    ]);
  });

  test('refuses an item field the selected event kind does not carry', () => {
    const parsed = githubWebhookSourceConfigSchema.safeParse({
      version: 1,
      webhookSecretEnv: 'ARCHON_SOURCE_PLUGIN_TEST_SECRET',
      host: 'github.com',
      bindings: [binding({ item: { field: 'subject.number' } })],
    });
    expect(parsed.error?.issues.map(issue => [issue.path.join('.'), issue.message])).toEqual([
      ['bindings.0.item.field', 'subject.number is unavailable for check.changed'],
    ]);
  });

  test("refuses a limit whose at-limit workflow is the binding's own", () => {
    const parsed = githubWebhookSourceConfigSchema.safeParse({
      version: 1,
      webhookSecretEnv: 'ARCHON_SOURCE_PLUGIN_TEST_SECRET',
      host: 'github.com',
      bindings: [
        binding({ limit: { name: 'react', starts: 2, atLimit: 'react-to-check' } }),
        binding({ bindingId: 'other', limit: { name: 'react', starts: 2, atLimit: 'escalate' } }),
      ],
    });
    expect(parsed.error?.issues.map(issue => issue.path.join('.'))).toEqual([
      'bindings.0.limit.atLimit',
    ]);
  });

  test('authenticates signed delivery and resolves its configured binding', async () => {
    const recorded = recorder();
    const github = await adapter(config(), recorded.intake);
    const payload = JSON.stringify(checkRunPayload());

    await expect(
      github.receiveWebhook(payload, sign(payload), 'delivery-1', 'check_run')
    ).resolves.toBe('accepted');

    expect(recorded.calls).toHaveLength(1);
    const intake = recorded.calls[0];
    expect(intake).toMatchObject({
      outcome: 'matched',
      receipt: {
        sourceInstanceId: 'github-primary',
        deliveryId: 'delivery-1',
        sourceActor: { source: 'github-primary', id: '4242' },
      },
      bindings: [
        {
          bindingId: 'check-build',
          hostId: 'workstation-1',
          runAsUserId: 'archon-operator',
          resource: 'repo:owner/repo',
          overlap: 'queue',
          launch: {
            cwd: '/srv/owner/repo',
            workflowName: 'react-to-check',
            inputs: { configured: true, lane: 'ci' },
          },
          // Field mappings carry event content, kept apart from the operator's literals.
          eventInputs: {
            repository: 'owner/repo',
            revision: 'opaque-revision-id',
            checkName: 'build',
          },
        },
      ],
    });
    expect(intake.bindings[0]?.bindingRevision).toMatch(/^[a-f0-9]{64}$/);
    expect(intake.bindings[0]?.runAsUserId).not.toBe(intake.receipt.sourceActor?.id);
  });

  test('rejects an invalid signature before trusted intake', async () => {
    const recorded = recorder();
    const github = await adapter(config(), recorded.intake);
    const payload = JSON.stringify(checkRunPayload());

    await expect(
      github.receiveWebhook(payload, 'sha256=invalid', 'attacker-delivery', 'check_run')
    ).resolves.toBe('invalid_signature');
    expect(recorded.calls).toEqual([]);
  });

  test('records authenticated malformed and unsupported deliveries', async () => {
    const recorded = recorder();
    const github = await adapter(config(), recorded.intake);
    const malformed = '{not-json';
    const unsupported = JSON.stringify({
      action: 'created',
      repository: { full_name: 'owner/repo' },
      sender: { id: 4242, login: 'event-author' },
    });

    await expect(
      github.receiveWebhook(malformed, sign(malformed), 'delivery-malformed', 'check_run')
    ).resolves.toBe('malformed');
    await expect(
      github.receiveWebhook(unsupported, sign(unsupported), 'delivery-unsupported', 'deployment')
    ).resolves.toBe('accepted');

    expect(recorded.calls).toHaveLength(2);
    expect(recorded.calls[0]).toMatchObject({ outcome: 'malformed', reason: 'invalid_json' });
    expect(recorded.calls[1]).toMatchObject({
      outcome: 'unsupported',
      reason: 'Unsupported GitHub event: deployment',
    });
  });

  test('records unmatched selectors and rejected required mappings without starting', async () => {
    const recorded = recorder();
    const triggerConfig = config([
      binding({
        bindingId: 'wrong-repository',
        selector: {
          kind: 'check.changed',
          actions: ['changed'],
          repository: { host: 'github.com', path: 'other/repo' },
        },
      }),
      binding({
        bindingId: 'requires-result',
        inputMapping: { result: { source: 'field', field: 'check.result' } },
      }),
    ]);
    const github = await adapter(triggerConfig, recorded.intake);
    const payload = JSON.stringify(checkRunPayload());

    await github.receiveWebhook(payload, sign(payload), 'delivery-no-start', 'check_run');

    expect(recorded.calls).toHaveLength(1);
    expect(recorded.calls[0]).toMatchObject({
      outcome: 'unmatched',
      bindings: [],
      evaluatedBindings: [
        {
          bindingId: 'wrong-repository',
          status: 'unmatched',
          reason: 'selector_did_not_match',
        },
        {
          bindingId: 'requires-result',
          status: 'rejected',
          reason: "Input 'result': Required event field check.result is unavailable",
        },
      ],
    });
  });

  test('delivers a label change with who made it, and a created comment with its author', async () => {
    const recorded = recorder();
    const github = await adapter(
      config([
        binding({
          bindingId: 'promote',
          selector: { kind: 'label.changed', actions: ['added'] },
          inputMapping: {
            number: { source: 'field', field: 'subject.number' },
            labeller: { source: 'field', field: 'label.actor.login' },
            labellerId: { source: 'field', field: 'label.actor.id' },
          },
        }),
        binding({
          bindingId: 'wake',
          selector: { kind: 'comment.changed', actions: ['created'] },
          inputMapping: {
            number: { source: 'field', field: 'subject.number' },
            author: { source: 'field', field: 'comment.author.login' },
          },
        }),
      ]),
      recorded.intake
    );
    const labelled = JSON.stringify({
      action: 'labeled',
      repository: { full_name: 'owner/repo' },
      sender: { id: 4242, login: 'maintainer' },
      issue: { number: 8, state: 'open' },
      label: { id: 1, name: 'archon-triage' },
    });
    const commented = JSON.stringify({
      action: 'created',
      repository: { full_name: 'owner/repo' },
      sender: { id: 5, login: 'reporter' },
      issue: { number: 8 },
      comment: { id: 900, user: { id: 5, login: 'reporter' }, body: 'more detail' },
    });

    await github.receiveWebhook(labelled, sign(labelled), 'delivery-label', 'issues');
    await github.receiveWebhook(commented, sign(commented), 'delivery-comment', 'issue_comment');

    expect(recorded.calls[0]).toMatchObject({
      outcome: 'matched',
      bindings: [
        {
          bindingId: 'promote',
          eventInputs: { number: 8, labeller: 'maintainer', labellerId: '4242' },
        },
      ],
    });
    expect(recorded.calls[1]).toMatchObject({
      outcome: 'matched',
      bindings: [{ bindingId: 'wake', eventInputs: { number: 8, author: 'reporter' } }],
    });
  });

  test('a binding with wake hands the engine the value its wait is matched on', async () => {
    const recorded = recorder();
    const github = await adapter(
      config([
        binding({
          bindingId: 'reviewed',
          selector: {
            kind: 'review.changed',
            actions: ['submitted', 'dismissed'],
            repository: { host: 'github.com', path: 'owner/repo' },
          },
          inputMapping: { state: { source: 'field', field: 'review.state' } },
          item: { field: 'subject.number', prefix: 'pr-' },
          wake: {
            workflow: 'host',
            wait: 'review',
            about: { field: 'review.commit' },
            input: 'waited',
            inputs: { item: { input: 'item' }, answers: { item: 'answers' } },
            checkout: 'waiting-run',
          },
        }),
      ]),
      recorded.intake
    );
    const review = (commit: string | null) =>
      JSON.stringify({
        action: 'submitted',
        repository: { full_name: 'owner/repo' },
        sender: { id: 5, login: 'reviewer' },
        pull_request: { number: 7, head: { sha: commit } },
        review: {
          id: 300,
          user: { id: 5, login: 'reviewer' },
          state: 'approved',
          commit_id: commit,
          body: 'looks good',
          submitted_at: '2026-09-22T10:00:00Z',
        },
      });
    const reviewed = review('c0ffee');
    await github.receiveWebhook(reviewed, sign(reviewed), 'delivery-review', 'pull_request_review');
    expect(recorded.calls[0]).toMatchObject({
      outcome: 'matched',
      bindings: [
        {
          bindingId: 'reviewed',
          eventInputs: { state: 'approved' },
          itemKey: 'pr-7',
          // What the waiting run carries is the engine's to read; the plugin passes it on.
          wake: {
            workflowName: 'host',
            wait: 'review',
            about: 'c0ffee',
            input: 'waited',
            inputs: { item: { input: 'item' }, answers: { item: 'answers' } },
            checkout: 'waiting-run',
          },
        },
      ],
    });
    // The review text is not part of anything the plugin hands on.
    expect(JSON.stringify(recorded.calls[0])).not.toContain('looks good');

    const unplaced = review(null);
    await github.receiveWebhook(unplaced, sign(unplaced), 'delivery-none', 'pull_request_review');
    expect(recorded.calls[1]).toMatchObject({
      outcome: 'unmatched',
      evaluatedBindings: [
        {
          bindingId: 'reviewed',
          status: 'rejected',
          reason: "Wake: field 'review.commit' is missing",
        },
      ],
    });
  });

  test('a binding with wake reads a field its event has', () => {
    const wake = { workflow: 'host', wait: 'checks', about: { field: 'check.revision' as const } };
    expect(
      githubWebhookSourceConfigSchema.safeParse({
        version: 1,
        webhookSecretEnv: 'ARCHON_SOURCE_PLUGIN_TEST_SECRET',
        host: 'github.com',
        bindings: [binding({ wake: { ...wake, about: { field: 'review.commit' } } })],
      }).success
    ).toBe(false);
    expect(config([binding({ wake })]).bindings[0]?.wake).toEqual(wake);
    const refused = (overrides: Record<string, unknown>) =>
      githubWebhookSourceConfigSchema
        .safeParse({
          version: 1,
          webhookSecretEnv: 'ARCHON_SOURCE_PLUGIN_TEST_SECRET',
          host: 'github.com',
          bindings: [binding(overrides)],
        })
        .error?.issues.map(issue => issue.message);
    // An input is mapped once: from the event, the met wait, or the waiting run.
    expect(refused({ wake: { ...wake, inputs: { revision: { input: 'revision' } } } })).toEqual([
      "input 'revision' is also mapped from the event or the met wait; map it once",
    ]);
    // The engine picks the lane of a start on the waiting run's checkout.
    expect(
      refused({
        wake: { ...wake, checkout: 'waiting-run' },
        launch: { ...binding().launch, isolation: { kind: 'in-place' } },
      })
    ).toEqual(["with checkout, isolation must be left out: the engine picks the start's lane"]);
  });
});

describe('GitHub source plugin starting on a pull request head', () => {
  const prLabelled = binding({
    bindingId: 'inspect',
    selector: {
      kind: 'label.changed',
      actions: ['added'],
      predicates: [{ field: 'subject.kind', equals: 'pr' }],
    },
    inputMapping: { number: { source: 'field', field: 'subject.number' } },
    checkout: 'pr-head',
  });
  const refused = (overrides: Record<string, unknown>) =>
    githubWebhookSourceConfigSchema
      .safeParse({
        version: 1,
        webhookSecretEnv: 'ARCHON_SOURCE_PLUGIN_TEST_SECRET',
        host: 'github.com',
        bindings: [{ ...prLabelled, ...overrides }],
      })
      .error?.issues.map(issue => issue.message);

  test('takes a selector that matches only pull requests, no isolation and no other checkout', () => {
    expect(refused({})).toBeUndefined();
    expect(refused({ selector: { kind: 'pr.lifecycle', actions: ['opened'] } })).toBeUndefined();
    expect(refused({ selector: { kind: 'label.changed', actions: ['added'] } })).toEqual([
      'checkout: pr-head needs a selector that matches only pull requests',
    ]);
    expect(
      refused({
        selector: {
          kind: 'label.changed',
          actions: ['added'],
          predicates: [{ field: 'subject.kind', in: ['pr', 'issue'] }],
        },
      })
    ).toEqual(['checkout: pr-head needs a selector that matches only pull requests']);
    expect(refused({ launch: { ...prLabelled.launch, isolation: { kind: 'in-place' } } })).toEqual([
      "with checkout, isolation must be left out: the engine picks the start's lane",
    ]);
    expect(
      refused({
        wake: {
          workflow: 'host',
          wait: 'w',
          about: { field: 'subject.number' },
          checkout: 'waiting-run',
        },
      })
    ).toContain('a binding takes one checkout');
  });

  test('names the pull request the event is about for the start', async () => {
    const recorded = recorder();
    const github = await adapter(config([prLabelled]), recorded.intake);
    const labelled = JSON.stringify({
      action: 'labeled',
      repository: { full_name: 'owner/repo' },
      sender: { id: 4242, login: 'maintainer' },
      pull_request: { number: 7, state: 'open', head: { sha: 'c0ffee', ref: 'feature' } },
      label: { id: 1, name: 'factory-review' },
    });

    await github.receiveWebhook(labelled, sign(labelled), 'delivery-pr-label', 'pull_request');

    expect(recorded.calls[0]).toMatchObject({
      outcome: 'matched',
      bindings: [
        {
          bindingId: 'inspect',
          checkoutPr: { repo: { host: 'github.com', path: 'owner/repo' }, number: 7 },
        },
      ],
    });
  });
});

describe('GitHub source plugin observing open waits', () => {
  /** A webhook's start as the observation of the wait on `item` makes it. */
  const observedFor = (start: ResourceStartBindingIntent, item: string) => ({
    ...start,
    ...(start.wake && { wake: { ...start.wake, observedItemKey: item } }),
  });
  const revision = 'opaque-revision-id';
  const remote = 'https://github.com/owner/repo.git';
  const wait: ObservedItemWait = {
    workflowName: 'host',
    event: 'checks',
    about: revision,
    subject: null,
    itemKey: 'pr-7',
    remote,
  };
  const reviewWait = { ...wait, event: 'review' };
  const checksWake = binding({
    bindingId: 'checks-done',
    selector: {
      kind: 'check.changed',
      actions: ['changed'],
      predicates: [{ field: 'check.phase', equals: 'completed' }],
    },
    wake: { workflow: 'host', wait: 'checks', about: { field: 'check.revision' } },
  });
  const reviewWake = binding({
    bindingId: 'reviewed',
    selector: { kind: 'review.changed', actions: ['submitted', 'dismissed'] },
    inputMapping: { state: { source: 'field', field: 'review.state' } },
    item: { field: 'subject.number', prefix: 'pr-' },
    wake: { workflow: 'host', wait: 'review', about: { field: 'review.commit' } },
  });
  const unit = (
    id: string,
    status: 'in_progress' | 'completed' | 'unknown',
    outcome: 'success' | 'failure' = 'success'
  ) => ({
    unit: { kind: 'check' as const, id, name: 'build' },
    nativeState: status,
    phase: status === 'in_progress' ? ('running' as const) : status,
    nativeResult: status === 'completed' ? outcome : null,
    result: status === 'completed' ? outcome : null,
    state:
      status !== 'completed'
        ? ('pending' as const)
        : outcome === 'success'
          ? ('green' as const)
          : ('red' as const),
  });
  const review = (id: string, state: string, commit: string) => ({
    kind: 'review' as const,
    id,
    author: { host: 'github.com', id: '5', login: 'reviewer' } as {
      host: string;
      id: string;
      login: string;
    } | null,
    commit,
    state,
    createdAt: '2026-09-22T10:00:00Z',
    url: `https://github.com/owner/repo/pull/7#pullrequestreview-${id}`,
    body: 'looks good',
  });
  function reader(
    units: CheckObservation[],
    reviews: ReturnType<typeof review>[] = [],
    host = 'github.com',
    runsPending: boolean | null = false,
    // The checks the pull request's base requires (null: not established).
    pr: {
      required?: CheckObservation[] | null;
      requiredUnknownReason?: string;
    } = {}
  ) {
    const reads: unknown[] = [];
    const required = pr.required === undefined ? [] : pr.required;
    return {
      reads,
      forge: {
        async commitChecks(input: { remote: string; revision: string }) {
          reads.push(input);
          if (input.revision === 'gone') throw new Error('commit not found');
          return {
            repo: { host, path: 'owner/repo' },
            branch: null,
            revision: input.revision,
            units,
            summary: summarizeChecks(units),
            runsPending,
          };
        },
        async prReviews(input: { remote: string; number: number }) {
          reads.push(input);
          return {
            ref: { repo: { host, path: 'owner/repo' }, number: input.number },
            items: reviews,
          };
        },
        async prChecks(input: { remote: string; number: number; revision: string }) {
          reads.push({ ...input, checks: true });
          return {
            ref: { repo: { host, path: 'owner/repo' }, number: input.number },
            revision: input.revision,
            units,
            summary: summarizeChecks(units),
            required:
              required === null ? null : { units: required, summary: summarizeChecks(required) },
            runsPending,
            ...(required === null && pr.requiredUnknownReason !== undefined
              ? { requiredUnknownReason: pr.requiredUnknownReason }
              : {}),
          };
        },
        issuesWithLabel: async (): Promise<never> => {
          throw new Error('no label read expected');
        },
        labelAdded: async (): Promise<never> => {
          throw new Error('no label read expected');
        },
        issuesOpened: async (): Promise<never> => {
          throw new Error('no opened-issue read expected');
        },
      },
    };
  }
  async function observer(bindings: unknown[], withSecret = false) {
    const plugin = await createGitHubWebhookSource({
      sourceInstanceId: 'github-primary',
      config: githubWebhookSourceConfigSchema.parse({
        version: 1,
        host: 'github.com',
        bindings,
        ...(withSecret ? { webhookSecretEnv: 'ARCHON_SOURCE_PLUGIN_TEST_SECRET' } : {}),
      }),
    });
    if (!plugin.observe) throw new Error('The GitHub source plugin observes waits');
    return { plugin, observe: plugin.observe.bind(plugin) };
  }

  test('a completed check at the waited commit is the start its webhook would make, on the wait’s item', async () => {
    const { observe } = await observer([checksWake], true);
    const { forge, reads } = reader([unit('77', 'completed'), unit('78', 'in_progress')]);
    const observed = await observe({ labels: [], waits: [wait], forge });
    expect(reads).toEqual([{ remote, revision }]);
    // The check still running starts nothing, so it is not recorded.
    expect(observed.acceptances).toHaveLength(1);

    const recorded = recorder();
    const github = await adapter(config([checksWake]), recorded.intake);
    const payload = JSON.stringify(
      checkRunPayload({
        action: 'completed',
        check_run: {
          id: 77,
          name: 'build',
          head_sha: revision,
          status: 'completed',
          conclusion: 'success',
          started_at: '2026-09-22T10:00:00Z',
          completed_at: '2026-09-22T10:05:00Z',
          pull_requests: [],
        },
      })
    );
    await github.receiveWebhook(payload, sign(payload), 'delivery-77', 'check_run');
    const [delivered] = recorded.calls[0]?.bindings ?? [];
    if (!delivered) throw new Error('The webhook delivery started the binding');
    // The observation is for the wait's item, apart from any item the binding maps.
    expect(observed.acceptances[0]?.bindings).toEqual([observedFor(delivered, 'pr-7')]);
    expect(observed.acceptances[0]?.receipt.deliveryId).toBe(
      `observe:check:github.com/owner/repo@${revision}:check:77:completed:success:checks-done:pr-7`
    );
  });

  test('each check at the commit is its own delivery, in the order read, a running one with no result', async () => {
    const anyCheck = binding({
      bindingId: 'any-check',
      selector: { kind: 'check.changed', actions: ['changed'] },
      wake: { workflow: 'host', wait: 'checks', about: { field: 'check.revision' } },
    });
    const { observe } = await observer([anyCheck]);
    const { forge } = reader([unit('78', 'in_progress'), unit('77', 'completed')]);
    const observed = await observe({ labels: [], waits: [wait], forge });
    expect(observed.acceptances.map(acceptance => acceptance.receipt.deliveryId)).toEqual([
      `observe:check:github.com/owner/repo@${revision}:check:78:running::any-check:pr-7`,
      `observe:check:github.com/owner/repo@${revision}:check:77:completed:success:any-check:pr-7`,
    ]);
  });

  test('the same state again is the same delivery; another item or binding is a new one', async () => {
    const otherWake = binding({
      bindingId: 'checks-done-too',
      selector: checksWake.selector,
      wake: { workflow: 'build', wait: 'checks', about: { field: 'check.revision' } },
    });
    const { observe } = await observer([checksWake, otherWake]);
    const { forge } = reader([unit('77', 'completed')]);
    const [first] = (await observe({ labels: [], waits: [wait], forge })).acceptances;
    const [second] = (await observe({ labels: [], waits: [wait], forge })).acceptances;
    expect(second?.receipt.deliveryId).toBe(first?.receipt.deliveryId ?? '');
    expect(second?.receipt.contentDigest).toBe(first?.receipt.contentDigest ?? '');
    // A wait that opened after the first observation, on another item or for another
    // workflow, is not a replay of a delivery made before it existed.
    const later = await observe({
      labels: [],
      waits: [wait, { ...wait, itemKey: 'issue-3' }, { ...wait, workflowName: 'build' }],
      forge,
    });
    expect(new Set(later.acceptances.map(a => a.receipt.deliveryId)).size).toBe(3);
  });

  test('a submitted review on the waited commit is the start its webhook would make', async () => {
    const { observe } = await observer([reviewWake], true);
    const { forge, reads } = reader(
      [],
      [
        review('300', 'APPROVED', revision),
        review('301', 'COMMENTED', 'older-commit'),
        review('302', 'PENDING', revision),
      ]
    );
    const observed = await observe({ labels: [], waits: [reviewWait], forge });
    expect(reads).toEqual([{ remote, number: 7 }]);
    // The review of another commit and the unsubmitted one are not recorded.
    expect(observed.acceptances).toHaveLength(1);

    const recorded = recorder();
    const github = await adapter(config([reviewWake]), recorded.intake);
    const payload = JSON.stringify({
      action: 'submitted',
      repository: { full_name: 'owner/repo' },
      sender: { id: 5, login: 'reviewer' },
      pull_request: { number: 7, head: { sha: revision } },
      review: {
        id: 300,
        user: { id: 5, login: 'reviewer' },
        state: 'approved',
        commit_id: revision,
        body: 'looks good',
        submitted_at: '2026-09-22T10:00:00Z',
      },
    });
    await github.receiveWebhook(payload, sign(payload), 'delivery-300', 'pull_request_review');
    const [delivered] = recorded.calls[0]?.bindings ?? [];
    if (!delivered) throw new Error('The webhook delivery started the binding');
    expect(observed.acceptances[0]?.bindings).toEqual([observedFor(delivered, 'pr-7')]);
    expect(observed.acceptances[0]?.receipt.deliveryId).toBe(
      'observe:review:github.com/owner/repo#7:300:submitted:reviewed:pr-7'
    );
    expect(JSON.stringify(observed.acceptances)).not.toContain('looks good');
  });

  test('a review wait on an issue item reads the pull request its subject names, by webhook and by observing', async () => {
    const bySubject = binding({
      bindingId: 'reviewed-by-subject',
      selector: { kind: 'review.changed', actions: ['submitted'] },
      inputMapping: {},
      wake: { workflow: 'host', wait: 'review', about: { field: 'review.commit' } },
    });
    const { observe } = await observer([bySubject], true);
    const { forge, reads } = reader([], [review('300', 'APPROVED', revision)]);
    const observed = await observe({
      labels: [],
      waits: [{ ...reviewWait, itemKey: 'issue-12', subject: { kind: 'pr', number: 34 } }],
      forge,
    });
    expect(reads).toEqual([{ remote, number: 34 }]);
    // The start carries the review's subject, which the engine matches against the wait.
    expect(observed.acceptances.map(a => a.bindings[0]?.wake?.subject)).toEqual([
      { kind: 'pr', number: 34 },
    ]);
    expect(observed.acceptances[0]?.receipt.deliveryId).toEndWith(':reviewed-by-subject:issue-12');

    // A wait that names no subject gives a binding that maps no item no pull request to read.
    const subjectless = await observe({
      labels: [],
      waits: [{ ...reviewWait, itemKey: 'issue-12' }],
      forge,
    });
    expect(subjectless.unserved).toEqual([
      {
        wait: { workflowName: 'host', event: 'review', about: revision, itemKey: 'issue-12' },
        reason: expect.any(String),
      },
    ]);

    // The webhook maps no item: it hands the engine the pull request as the wake's subject.
    const recorded = recorder();
    const github = await adapter(config([bySubject]), recorded.intake);
    const payload = JSON.stringify({
      action: 'submitted',
      repository: { full_name: 'owner/repo' },
      sender: { id: 5, login: 'reviewer' },
      pull_request: { number: 34, head: { sha: revision } },
      review: {
        id: 300,
        user: { id: 5, login: 'reviewer' },
        state: 'approved',
        commit_id: revision,
        body: '',
        submitted_at: '2026-09-22T10:00:00Z',
      },
    });
    await github.receiveWebhook(payload, sign(payload), 'delivery-34', 'pull_request_review');
    const [delivered] = recorded.calls[0]?.bindings ?? [];
    expect(delivered?.itemKey).toBeUndefined();
    expect(delivered?.wake?.subject).toEqual({ kind: 'pr', number: 34 });
    if (!delivered) throw new Error('The webhook delivery started the binding');
    expect(observed.acceptances[0]?.bindings).toEqual([observedFor(delivered, 'issue-12')]);
  });

  test('an observed review keeps the item the binding maps, as its webhook would', async () => {
    const { observe } = await observer([reviewWake]);
    const { forge, reads } = reader([], [review('300', 'APPROVED', revision)]);
    // pr-7 waits for a review of pull request 8: the review maps to pr-8, not to pr-7.
    const observed = await observe({
      labels: [],
      waits: [{ ...reviewWait, subject: { kind: 'pr', number: 8 } }],
      forge,
    });
    expect(reads).toEqual([{ remote, number: 8 }]);
    expect(observed.acceptances.map(a => a.bindings[0]?.itemKey)).toEqual(['pr-8']);
  });

  test('a binding that cannot start on the waited event says why', async () => {
    const mapsAuthor = binding({
      ...reviewWake,
      inputMapping: { reviewer: { source: 'field', field: 'review.author.login' } },
    });
    const { observe } = await observer([mapsAuthor]);
    const { forge } = reader([], [{ ...review('300', 'APPROVED', revision), author: null }]);
    const observed = await observe({ labels: [], waits: [reviewWait], forge });
    expect(observed.acceptances).toEqual([]);
    expect(observed.unserved).toHaveLength(1);
    expect(observed.unserved[0]?.reason).toContain("binding 'reviewed' rejects the event");
    expect(observed.unserved[0]?.reason).toContain('review.author.login');
  });

  test('one unreadable commit does not stop the others', async () => {
    const { observe } = await observer([checksWake]);
    const { forge } = reader([unit('77', 'completed')]);
    const observed = await observe({
      labels: [],
      waits: [{ ...wait, about: 'gone', itemKey: 'pr-8' }, wait],
      forge,
    });
    expect(observed.failed).toEqual([
      {
        wait: { workflowName: 'host', event: 'checks', about: 'gone', itemKey: 'pr-8' },
        reason: 'commit not found',
      },
    ]);
    expect(observed.acceptances.map(a => a.bindings[0]?.wake?.observedItemKey)).toEqual(['pr-7']);
  });

  test('a re-run at the same commit is a new delivery', async () => {
    const { observe } = await observer([checksWake]);
    let calls = 0;
    const forge = {
      async commitChecks(input: { remote: string; revision: string }) {
        calls += 1;
        const id = calls === 1 ? '77' : '88';
        return {
          repo: { host: 'github.com', path: 'owner/repo' },
          branch: null,
          revision: input.revision,
          units: [unit(id, 'completed')],
          summary: {
            state: 'green' as const,
            counts: { total: 1, green: 1, red: 0, pending: 0, gated: 0, unknown: 0 },
          },
        };
      },
      async prReviews(): Promise<never> {
        throw new Error('no review read expected');
      },
      async prChecks(): Promise<never> {
        throw new Error('no pull request checks read expected');
      },
      async issuesWithLabel(): Promise<never> {
        throw new Error('no label read expected');
      },
      async labelAdded(): Promise<never> {
        throw new Error('no label read expected');
      },
      async issuesOpened(): Promise<never> {
        throw new Error('no opened-issue read expected');
      },
    };
    const first = await observe({ labels: [], waits: [wait], forge });
    const second = await observe({ labels: [], waits: [wait], forge });
    expect(calls).toBe(2);
    expect(first.acceptances[0]?.receipt.deliveryId).toContain(':77:');
    expect(second.acceptances[0]?.receipt.deliveryId).toContain(':88:');
    expect(second.acceptances[0]?.receipt.deliveryId).not.toBe(
      first.acceptances[0]?.receipt.deliveryId
    );
  });

  test('pending, empty, failed, and unknown checks are read again, and so are reviews', async () => {
    const pending = await observer([checksWake]);
    const pendingRead = reader([unit('77', 'in_progress')]);
    await pending.observe({ labels: [], waits: [wait], forge: pendingRead.forge });
    await pending.observe({ labels: [], waits: [wait], forge: pendingRead.forge });
    expect(pendingRead.reads).toHaveLength(2);

    const empty = await observer([checksWake]);
    const emptyRead = reader([]);
    await empty.observe({ labels: [], waits: [wait], forge: emptyRead.forge });
    await empty.observe({ labels: [], waits: [wait], forge: emptyRead.forge });
    expect(emptyRead.reads).toHaveLength(2);

    const unknown = await observer([checksWake]);
    const unknownRead = reader([unit('77', 'unknown')]);
    await unknown.observe({ labels: [], waits: [wait], forge: unknownRead.forge });
    await unknown.observe({ labels: [], waits: [wait], forge: unknownRead.forge });
    expect(unknownRead.reads).toHaveLength(2);

    const missing = await observer([checksWake]);
    const missingRead = reader([unit('77', 'completed')]);
    const gone = { ...wait, about: 'gone' };
    await missing.observe({ labels: [], waits: [gone], forge: missingRead.forge });
    await missing.observe({ labels: [], waits: [gone], forge: missingRead.forge });
    expect(missingRead.reads).toHaveLength(2);

    const reviews = await observer([reviewWake]);
    const reviewRead = reader([], [review('300', 'APPROVED', revision)]);
    await reviews.observe({ labels: [], waits: [reviewWait], forge: reviewRead.forge });
    await reviews.observe({ labels: [], waits: [reviewWait], forge: reviewRead.forge });
    expect(reviewRead.reads).toHaveLength(2);
  });

  test('a commit that leaves the plan is read again when it returns', async () => {
    const { observe } = await observer([checksWake]);
    const { forge, reads } = reader([unit('77', 'completed')]);
    await observe({ labels: [], waits: [wait], forge });
    await observe({ labels: [], waits: [{ ...wait, about: 'other-revision' }], forge });
    await observe({ labels: [], waits: [wait], forge });
    expect(reads).toEqual([
      { remote, revision },
      { remote, revision: 'other-revision' },
      { remote, revision },
    ]);
  });

  test('checks on another host are not remembered', async () => {
    const { observe } = await observer([checksWake]);
    const { forge, reads } = reader([unit('77', 'completed')], [], 'gitlab.example.com');
    await observe({ labels: [], waits: [wait], forge });
    await observe({ labels: [], waits: [wait], forge });
    expect(reads).toHaveLength(2);
  });

  test('a rate-limited check read is reported as a failure', async () => {
    const { observe } = await observer([checksWake]);
    const observed = await observe({
      labels: [],
      waits: [wait],
      forge: {
        commitChecks: async () => {
          throw Object.assign(new Error('slow down'), { kind: 'rate_limited' });
        },
        prReviews: async () => {
          throw new Error('no review read expected');
        },
        prChecks: async () => {
          throw new Error('no pull request checks read expected');
        },
        issuesWithLabel: async () => {
          throw new Error('no label read expected');
        },
        labelAdded: async () => {
          throw new Error('no label read expected');
        },
        issuesOpened: async () => {
          throw new Error('no opened-issue read expected');
        },
      },
    });
    expect(observed.failed).toEqual([
      {
        wait: { workflowName: 'host', event: 'checks', about: revision, itemKey: 'pr-7' },
        reason: 'slow down',
      },
    ]);
  });

  test('names each wait it binds but cannot read, and evaluates no binding nobody waits on', async () => {
    const unwaited = binding({ bindingId: 'any-check' });
    const { observe } = await observer([checksWake, reviewWake, unwaited]);
    const { forge, reads } = reader([unit('77', 'completed')]);
    const observed = await observe({
      labels: [],
      waits: [
        { ...reviewWait, itemKey: 'issue-3' },
        { ...wait, remote: null },
        { ...wait, workflowName: 'unbound' },
      ],
      forge,
    });
    expect(reads).toEqual([]);
    expect(observed).toEqual({
      acceptances: [],
      failed: [],
      labelAcceptances: [],
      labelFailures: [],
      unserved: [
        {
          wait: { workflowName: 'host', event: 'review', about: revision, itemKey: 'issue-3' },
          reason: "the wait names no pull request, as its subject or as item 'issue-3'",
        },
        {
          wait: { workflowName: 'host', event: 'checks', about: revision, itemKey: 'pr-7' },
          reason: "the wait's project has no repository URL",
        },
      ],
    });
  });

  test('a waited commit on another forge host is named as not observed', async () => {
    const { observe } = await observer([checksWake]);
    const { forge } = reader([unit('77', 'completed')], [], 'gitlab.example.com');
    expect(await observe({ labels: [], waits: [wait], forge })).toEqual({
      acceptances: [],
      failed: [],
      labelAcceptances: [],
      labelFailures: [],
      unserved: [
        {
          wait: { workflowName: 'host', event: 'checks', about: revision, itemKey: 'pr-7' },
          reason: "the wait's repository is not on github.com",
        },
      ],
    });
  });

  const settledWake = binding({
    bindingId: 'checks-settled',
    selector: { kind: 'checks.settled', actions: ['settled'] },
    inputMapping: { result: { source: 'field', field: 'checks.result' } },
    item: { field: 'subject.number', prefix: 'pr-' },
    wake: { workflow: 'host', wait: 'checks', about: { field: 'checks.revision' } },
  });

  test('a pull request’s checks wake a settled-check wait once, when none is still pending', async () => {
    const { observe } = await observer([settledWake]);
    // A failure while another check still runs reads red, but has not settled.
    const running = reader([
      unit('77', 'completed'),
      unit('78', 'completed', 'failure'),
      unit('79', 'in_progress'),
    ]);
    expect(
      (await observe({ labels: [], waits: [wait], forge: running.forge })).acceptances
    ).toEqual([]);

    const done = reader([
      unit('77', 'completed'),
      unit('78', 'completed', 'failure'),
      unit('79', 'completed'),
    ]);
    const { acceptances } = await observe({ labels: [], waits: [wait], forge: done.forge });
    // Read through the pull request item pr-7 names, at the commit the wait names.
    expect(done.reads).toEqual([{ remote, number: 7, revision, checks: true }]);
    expect(acceptances).toHaveLength(1);
    const [start] = acceptances[0]?.bindings ?? [];
    expect(start?.wake?.about).toBe(revision);
    expect(start?.wake?.observedItemKey).toBe('pr-7');
    expect(start?.eventInputs).toEqual({ result: 'red' });
    const deliveryId = acceptances[0]?.receipt.deliveryId ?? '';
    expect(deliveryId).toStartWith(
      `observe:checks-settled:github.com/owner/repo#7@${revision}:red:`
    );
    expect(deliveryId).toEndWith(':checks-settled:pr-7');

    // The same settled state observed again is the same delivery, which the engine replays.
    const again = await observe({ labels: [], waits: [wait], forge: done.forge });
    expect(again.acceptances.map(a => a.receipt.deliveryId)).toEqual([deliveryId]);

    // A rerun has new check-run ids, so the same outcomes settle as a new delivery.
    const rerun = reader([
      unit('77', 'completed'),
      unit('88', 'completed', 'failure'),
      unit('79', 'completed'),
    ]);
    const after = await observe({ labels: [], waits: [wait], forge: rerun.forge });
    expect(after.acceptances).toHaveLength(1);
    expect(after.acceptances[0]?.receipt.deliveryId).toStartWith(
      `observe:checks-settled:github.com/owner/repo#7@${revision}:red:`
    );
    expect(after.acceptances[0]?.receipt.deliveryId).not.toBe(deliveryId);

    // A plugin that does not say whether CI runs are pending gives no settled event.
    const unsaid = reader([unit('77', 'completed')], [], 'github.com', null);
    expect((await observe({ labels: [], waits: [wait], forge: unsaid.forge })).acceptances).toEqual(
      []
    );
  });

  test('a required check of the base that has not reported keeps the checks unsettled', async () => {
    const { observe } = await observer([settledWake]);
    const expected = {
      unit: { kind: 'check' as const, id: 'deploy', name: 'deploy' },
      nativeState: 'expected',
      phase: 'pending' as const,
      nativeResult: null,
      result: null,
      state: 'pending' as const,
    };
    const missing = reader([unit('77', 'completed')], [], 'github.com', false, {
      required: [expected],
    });
    expect(
      (await observe({ labels: [], waits: [wait], forge: missing.forge })).acceptances
    ).toEqual([]);
    // Nor when the plugin did not establish the required set.
    const unknown = reader([unit('77', 'completed')], [], 'github.com', false, { required: null });
    expect(
      (await observe({ labels: [], waits: [wait], forge: unknown.forge })).acceptances
    ).toEqual([]);
  });

  test('a settled-check wait the policy read cannot settle is named as not observed', async () => {
    const { observe } = await observer([settledWake]);
    const { forge } = reader([unit('77', 'completed')], [], 'github.com', false, {
      required: null,
      requiredUnknownReason: 'GitHub API request failed with HTTP 403',
    });
    const observed = await observe({ labels: [], waits: [wait], forge });
    expect(observed.acceptances).toEqual([]);
    expect(observed.unserved).toEqual([
      {
        wait: { workflowName: 'host', event: 'checks', about: revision, itemKey: 'pr-7' },
        reason: 'the checks cannot settle: GitHub API request failed with HTTP 403',
      },
    ]);
  });

  test('a settled-check wait is read at its own commit, and needs a pull request', async () => {
    const { observe } = await observer([settledWake]);
    // Whatever the pull request's head is now, the checks are read at the commit the wait
    // names, so a push after the last check finished does not lose them.
    const pushed = reader([unit('77', 'completed')]);
    const settled = await observe({ labels: [], waits: [wait], forge: pushed.forge });
    expect(pushed.reads).toEqual([{ remote, number: 7, revision, checks: true }]);
    expect(settled.acceptances.map(a => a.bindings[0]?.wake?.about)).toEqual([revision]);
    const { forge, reads } = reader([unit('77', 'completed')]);
    const observed = await observe({ labels: [], waits: [{ ...wait, itemKey: 'issue-3' }], forge });
    expect(reads).toEqual([]);
    expect(observed.unserved.map(entry => entry.reason)).toEqual([
      "the wait names no pull request, as its subject or as item 'issue-3'",
    ]);
  });

  test('a commit status posted again with the same result settles as the same delivery', async () => {
    const { observe } = await observer([settledWake]);
    const status = (id: string, context: string) => ({
      unit: { kind: 'commit_status' as const, id, name: context },
      nativeState: 'success',
      phase: 'completed' as const,
      nativeResult: 'success',
      result: 'success' as const,
      state: 'green' as const,
    });
    const first = await observe({
      labels: [],
      waits: [wait],
      forge: reader([status('100', 'build')]).forge,
    });
    const again = await observe({
      labels: [],
      waits: [wait],
      forge: reader([status('101', 'Build')]).forge,
    });
    expect(first.acceptances).toHaveLength(1);
    expect(again.acceptances.map(a => a.receipt.deliveryId)).toEqual([
      first.acceptances[0]?.receipt.deliveryId,
    ]);
  });

  test('past its deadline a wait is read for settled checks only', async () => {
    const { observe } = await observer([settledWake, checksWake, reviewWake]);
    const { forge, reads } = reader(
      [unit('77', 'completed')],
      [review('300', 'APPROVED', revision)]
    );
    const observed = await observe({
      labels: [],
      waits: [
        { ...wait, pastDeadline: true },
        { ...reviewWait, pastDeadline: true },
      ],
      forge,
    });
    // The review and the per-check binding keep their cutoff: only the checks are read.
    expect(reads).toEqual([{ remote, number: 7, revision, checks: true }]);
    expect(observed.acceptances.map(a => a.bindings[0]?.bindingId)).toEqual(['checks-settled']);

    // Past the deadline a read wakes nothing while a check still runs, a failure already in
    // or not; once the check finishes, a later read still wakes the open wait.
    const late = { ...wait, pastDeadline: true as const };
    const running = reader([unit('77', 'completed', 'failure'), unit('78', 'in_progress')]);
    expect(
      (await observe({ labels: [], waits: [late], forge: running.forge })).acceptances
    ).toEqual([]);
    const finished = reader([unit('77', 'completed', 'failure'), unit('78', 'completed')]);
    const woken = await observe({ labels: [], waits: [late], forge: finished.forge });
    expect(woken.acceptances.map(a => a.bindings[0]?.eventInputs)).toEqual([{ result: 'red' }]);
  });

  test('declares reads past the deadline only for settled-check wakes', async () => {
    const { plugin } = await observer([settledWake, checksWake, reviewWake]);
    expect(plugin.pastDeadlineWakes).toEqual([{ workflow: 'host', wait: 'checks' }]);
  });

  test('a source that receives webhooks delivers settled checks only by observing', async () => {
    // A check's webhook does not meet a settled-check wait: it is recorded unmatched.
    const recorded = recorder();
    const github = await adapter(config([settledWake]), recorded.intake);
    const payload = JSON.stringify(
      checkRunPayload({
        action: 'completed',
        check_run: {
          ...(checkRunPayload().check_run as Record<string, unknown>),
          head_sha: revision,
          status: 'completed',
          conclusion: 'success',
        },
      })
    );
    await github.receiveWebhook(payload, sign(payload), 'delivery-77', 'check_run');
    expect(recorded.calls.map(call => call.outcome)).toEqual(['unmatched']);

    const { observe } = await observer([settledWake], true);
    const { forge } = reader([unit('77', 'completed')]);
    const observed = await observe({ labels: [], waits: [wait], forge });
    expect(observed.acceptances.map(a => a.bindings[0]?.bindingId)).toEqual(['checks-settled']);
  });

  test('a source with no webhook secret refuses every delivery', async () => {
    const { plugin } = await observer([checksWake]);
    const payload = JSON.stringify(checkRunPayload());
    expect(
      await plugin.receive({
        body: payload,
        headers: { 'x-hub-signature-256': sign(payload), 'x-github-event': 'check_run' },
        receivedAt: '2026-09-22T10:00:00.000Z',
      })
    ).toEqual({ status: 'rejected', reason: 'unauthenticated' });
  });
});

describe('GitHub source plugin settled checks, observed through the engine', () => {
  const roots: string[] = [];
  afterAll(async () => {
    await Promise.all(roots.map(removeTempTree));
  });

  test('a wait opened after its checks finished is met on the first pass, and once', async () => {
    const revision = 'a'.repeat(40);
    const remote = 'https://github.com/owner/repo.git';
    const root = await mkdtemp(join(tmpdir(), 'archon-settled-observe-'));
    roots.push(root);
    const configPath = join(root, 'sources.json');
    await writeFile(
      configPath,
      JSON.stringify({
        version: 1,
        sources: [
          {
            sourceInstanceId: 'github-primary',
            module: join(import.meta.dir, 'source-plugin.ts'),
            config: {
              version: 1,
              webhookSecretEnv: 'ARCHON_SOURCE_PLUGIN_TEST_SECRET',
              host: 'github.com',
              bindings: [
                binding({
                  bindingId: 'checks-settled',
                  selector: { kind: 'checks.settled', actions: ['settled'] },
                  inputMapping: {},
                  item: { field: 'subject.number', prefix: 'pr-' },
                  wake: { workflow: 'host', wait: 'checks', about: { field: 'checks.revision' } },
                }),
              ],
            },
            observe: { everySeconds: 15 },
          },
        ],
      })
    );
    const receipts = new Map<string, SourceReceiptAcceptance>();
    const sources = await loadWebhookSourcePlugins(configPath, {
      acceptReceipt: async input => {
        const deliveryId = input.receipt.deliveryId ?? input.receipt.id;
        const replay = receipts.has(deliveryId);
        if (!replay) receipts.set(deliveryId, input);
        return { receiptId: deliveryId, replay };
      },
      isKnownUser: async () => true,
      hasDeliveryReceipt: async (_source, deliveryId) => receipts.has(deliveryId),
      getReceipt: async () => null,
    });
    // Every check had completed by the time the waiting run completed and opened the wait,
    // so no webhook delivery follows; the first pass reads the settled state.
    const completed = (id: string) => ({
      unit: { kind: 'check' as const, id, name: `check-${id}` },
      nativeState: 'completed',
      phase: 'completed' as const,
      nativeResult: 'success',
      result: 'success' as const,
      state: 'green' as const,
    });
    const units = [completed('1'), completed('2'), completed('3')];
    let reads = 0;
    const refused = async (): Promise<never> => {
      throw new Error('no read expected');
    };
    const observer = createItemWaitObserver({
      sources,
      store: {
        listOpenItemWaits: async () => [
          {
            id: 'wait-1',
            itemId: 'item-1',
            runId: 'run-1',
            workflowName: 'host',
            position: 0,
            event: 'checks',
            about: revision,
            subject: null,
            openedAt: '2026-01-01T00:00:00.000Z',
            deadlineAt: new Date(Date.now() + 86_400_000).toISOString(),
            closed: null,
          },
        ],
        getItem: (async () => ({ key: 'pr-7' })) as never,
        getWorkflowRun: (async () => ({ codebase_id: 'codebase-1' })) as never,
        getCodebase: (async () => ({ repository_url: remote })) as never,
      },
      forge: {
        // The second read lists the same checks in another order: still the same state.
        prChecks: async input => ({
          ref: { repo: { host: 'github.com', path: 'owner/repo' }, number: input.number },
          revision: input.revision,
          units: reads++ === 0 ? units : [...units].reverse(),
          summary: summarizeChecks(units),
          required: { units: [], summary: summarizeChecks([]) },
          runsPending: false,
        }),
        commitChecks: refused,
        prReviews: refused,
        issuesWithLabel: refused,
        labelAdded: refused,
        issuesOpened: refused,
      },
    });
    const [first] = (await observer?.pass(new Date())) ?? [];
    expect(first?.error).toBeUndefined();
    expect(first?.receipts).toHaveLength(1);
    expect(first?.receipts[0]).toStartWith('observe:checks-settled:');
    const [second] = (await observer?.pass(new Date(Date.now() + 15_000))) ?? [];
    expect(second?.receipts).toEqual([]);
    expect(second?.replayed).toEqual(first?.receipts ?? []);
  });
});

describe('GitHub source plugin observing label bindings', () => {
  const repo = { host: 'github.com', path: 'owner/repo' };
  const intake = (overrides: Record<string, unknown> = {}) =>
    binding({
      bindingId: 'factory-intake',
      selector: {
        kind: 'label.changed',
        actions: ['added'],
        repository: repo,
        predicates: [{ field: 'label.name', equals: 'factory' }],
      },
      inputMapping: {
        number: { source: 'field', field: 'subject.number' },
        labeller: { source: 'field', field: 'label.actor.login' },
      },
      item: { field: 'subject.number', prefix: 'issue-' },
      ...overrides,
    });
  async function labelSource(bindings: unknown[], withSecret = false) {
    return createGitHubWebhookSource({
      sourceInstanceId: 'github-primary',
      config: githubWebhookSourceConfigSchema.parse({
        version: 1,
        host: 'github.com',
        bindings,
        ...(withSecret ? { webhookSecretEnv: 'ARCHON_SOURCE_PLUGIN_TEST_SECRET' } : {}),
      }),
    });
  }
  /** Issue 8 labelled by event 555, pull request 9 by event 556, and issue 10 with no add. */
  function labelReader() {
    const reads: string[] = [];
    return {
      reads,
      forge: {
        commitChecks: async (): Promise<never> => {
          throw new Error('no check read expected');
        },
        prReviews: async (): Promise<never> => {
          throw new Error('no review read expected');
        },
        prChecks: async (): Promise<never> => {
          throw new Error('no pull request checks read expected');
        },
        async issuesWithLabel(input: { repo: typeof repo; label: string }) {
          reads.push(`list ${input.label}`);
          const item = (number: number, kind: 'issue' | 'pr') => ({
            ref: { repo, number },
            kind,
            url: `https://github.com/owner/repo/issues/${String(number)}`,
            state: 'open' as const,
          });
          return { ...input, items: [item(8, 'issue'), item(9, 'pr'), item(10, 'issue')] };
        },
        async labelAdded(input: {
          repo: typeof repo;
          kind: 'issue' | 'pr';
          number: number;
          label: string;
        }) {
          reads.push(`added ${input.kind} ${String(input.number)}`);
          return {
            subject: { kind: input.kind, ref: { repo, number: input.number } },
            name: input.label,
            added:
              input.number === 8 || input.number === 9
                ? {
                    id: String(547 + input.number),
                    at: '2026-11-23T10:00:00Z',
                    actor: {
                      host: 'github.com',
                      id: '4242',
                      login: 'maintainer',
                      type: 'user' as const,
                    },
                  }
                : null,
          };
        },
        issuesOpened: async (): Promise<never> => {
          throw new Error('no opened-issue read expected');
        },
      },
    };
  }

  test('called as an engine without opened-issue reads calls it, the result has no new field', async () => {
    const plugin = await labelSource([
      intake({
        bindingId: 'triage',
        selector: { kind: 'issue.lifecycle', actions: ['opened'], repository: repo },
        inputMapping: { number: { source: 'field', field: 'subject.number' } },
      }),
    ]);
    const { forge } = labelReader();
    const observed = await plugin.observe?.({ waits: [], labels: [], forge });
    // An older engine parses the observation strictly; a key it does not know fails the pass.
    expect(observed).toBeDefined();
    expect(Object.keys(observed ?? {})).not.toContain('openedIssueFailures');
  });

  test('declares one read per labelled binding, and names each it cannot observe', async () => {
    const plugin = await labelSource([
      intake({
        selector: {
          kind: 'label.changed',
          actions: ['added'],
          repository: repo,
          predicates: [{ field: 'label.name', in: ['factory', 'urgent'] }],
        },
      }),
      intake({
        bindingId: 'pr-labels',
        selector: {
          kind: 'label.changed',
          actions: ['added'],
          repository: repo,
          subject: { kind: 'pr', number: 3 },
          predicates: [{ field: 'label.name', equals: 'factory' }],
        },
      }),
      intake({
        bindingId: 'anywhere',
        selector: {
          kind: 'label.changed',
          actions: ['added'],
          predicates: [{ field: 'label.name', equals: 'factory' }],
        },
      }),
      intake({
        bindingId: 'any-label',
        selector: { kind: 'label.changed', actions: ['added'], repository: repo },
      }),
      intake({
        bindingId: 'removed-only',
        selector: {
          kind: 'label.changed',
          actions: ['removed'],
          repository: repo,
          predicates: [{ field: 'label.name', equals: 'factory' }],
        },
      }),
      intake({
        bindingId: 'waking',
        wake: { workflow: 'host', wait: 'labelled', about: { field: 'label.name' } },
      }),
      intake({
        bindingId: 'elsewhere',
        selector: {
          kind: 'label.changed',
          actions: ['added'],
          repository: { host: 'gitlab.example.com', path: 'owner/repo' },
          predicates: [{ field: 'label.name', equals: 'factory' }],
        },
      }),
      binding(),
    ]);
    expect(plugin.observedLabels).toEqual({
      reads: [
        { bindingId: 'factory-intake', repo, label: 'factory' },
        { bindingId: 'factory-intake', repo, label: 'urgent' },
        { bindingId: 'pr-labels', repo, label: 'factory' },
      ],
      unserved: [
        { bindingId: 'anywhere', reason: 'the selector names no repository to list' },
        { bindingId: 'any-label', reason: 'the selector names no label' },
        { bindingId: 'removed-only', reason: 'only an added label is observed' },
        { bindingId: 'waking', reason: 'a label wake is not observed' },
        { bindingId: 'elsewhere', reason: "the selector's repository is not on github.com" },
      ],
    });
    // A source that receives webhooks gets its label events by webhook, never twice.
    expect((await labelSource([intake()], true)).observedLabels).toEqual({
      reads: [],
      unserved: [
        {
          bindingId: 'factory-intake',
          reason: 'this source receives webhooks; label events arrive by webhook',
        },
      ],
    });
  });

  const onlyKind = (kind: 'issue' | 'pr', overrides: Record<string, unknown> = {}) =>
    intake({
      selector: {
        kind: 'label.changed',
        actions: ['added'],
        repository: repo,
        predicates: [
          { field: 'label.name', equals: 'factory' },
          { field: 'subject.kind', equals: kind },
        ],
      },
      ...overrides,
    });

  test('a labelled issue is the start its webhook would make; a pull request is not read', async () => {
    const issues = onlyKind('issue');
    const plugin = await labelSource([issues]);
    const { forge, reads } = labelReader();
    const read = { bindingId: 'factory-intake', repo, label: 'factory' };
    const observed = await plugin.observe?.({
      waits: [],
      labels: [{ ...read, seenSince: '2026-11-01T00:00:00Z' }],
      forge,
    });
    expect(reads).toEqual(['list factory', 'added issue 8', 'added issue 10']);
    expect(observed?.labelFailures).toEqual([
      {
        bindingId: 'factory-intake',
        label: 'factory',
        number: 10,
        reason: 'the forge records no add',
      },
    ]);
    const [accepted] = (observed?.labelAcceptances ?? []).map(entry => entry.acceptance);
    expect(observed?.labelAcceptances).toHaveLength(1);
    expect(observed?.acceptances).toEqual([]);
    expect(accepted?.receipt.deliveryId).toBe(
      'observe:label:github.com/owner/repo#8:555:factory-intake'
    );

    // The webhook for the same add starts the same binding with the same inputs and item.
    const recorded = recorder();
    const github = await adapter(config([issues]), recorded.intake);
    const payload = JSON.stringify({
      action: 'labeled',
      repository: { full_name: 'owner/repo' },
      sender: { id: 4242, login: 'maintainer', type: 'User' },
      issue: { number: 8, state: 'open' },
      label: { id: 1, name: 'factory' },
    });
    await github.receiveWebhook(payload, sign(payload), 'delivery-label', 'issues');
    expect(accepted?.outcome).toBe('matched');
    expect(accepted?.bindings).toEqual(recorded.calls[0]?.bindings ?? []);

    // On the read's first sight, or when the add is older than it, the same add is recorded
    // under the same delivery, unmatched.
    const seeded = await plugin.observe?.({
      waits: [],
      labels: [{ ...read, seenSince: null }],
      forge: labelReader().forge,
    });
    const older = await plugin.observe?.({
      waits: [],
      labels: [{ ...read, seenSince: '2026-11-24T00:00:00Z' }],
      forge: labelReader().forge,
    });
    expect(older?.labelAcceptances.map(entry => entry.acceptance.outcome)).toEqual(['unmatched']);
    expect(seeded?.labelAcceptances.map(entry => entry.acceptance)).toMatchObject([
      { outcome: 'unmatched', bindings: [], receipt: { deliveryId: accepted?.receipt.deliveryId } },
    ]);
    expect(seeded?.labelAcceptances[0]?.acceptance.receipt.contentDigest).toBe(
      accepted?.receipt.contentDigest
    );
  });

  test('a labelled issue whose input mapping fails is recorded once as a refused start on its item', async () => {
    const broken = onlyKind('issue', {
      inputMapping: { labelId: { source: 'field', field: 'label.id' } },
    });
    const plugin = await labelSource([broken]);
    const read = { bindingId: 'factory-intake', repo, label: 'factory' };
    const observed = await plugin.observe?.({
      waits: [],
      labels: [{ ...read, seenSince: '2026-11-01T00:00:00Z' }],
      forge: labelReader().forge,
    });
    // Recorded, not reported as a pass failure: the receipt holds the refusal and its item.
    expect(observed?.labelFailures.map(failure => failure.reason)).toEqual([
      'the forge records no add',
    ]);
    expect(observed?.labelAcceptances.map(entry => entry.acceptance)).toMatchObject([
      {
        outcome: 'unmatched',
        bindings: [],
        receipt: { deliveryId: 'observe:label:github.com/owner/repo#8:555:factory-intake' },
        evaluatedBindings: [
          {
            bindingId: 'factory-intake',
            status: 'rejected',
            itemKey: 'issue-8',
            reason: expect.stringContaining('label.id'),
          },
        ],
      },
    ]);
  });

  test('a labelled pull request is the start its webhook would make; an issue is not read', async () => {
    const prs = onlyKind('pr', { item: { field: 'subject.number', prefix: 'pr-' } });
    const plugin = await labelSource([prs]);
    const { forge, reads } = labelReader();
    const observed = await plugin.observe?.({
      waits: [],
      labels: [
        { bindingId: 'factory-intake', repo, label: 'factory', seenSince: '2026-11-01T00:00:00Z' },
      ],
      forge,
    });
    expect(reads).toEqual(['list factory', 'added pr 9']);
    expect(observed?.labelFailures).toEqual([]);
    const [accepted] = (observed?.labelAcceptances ?? []).map(entry => entry.acceptance);
    expect(observed?.labelAcceptances).toHaveLength(1);
    expect(accepted?.receipt.deliveryId).toBe(
      'observe:label:github.com/owner/repo#9:556:factory-intake'
    );
    expect(accepted?.outcome).toBe('matched');
    expect(accepted?.bindings.map(start => start.itemKey)).toEqual(['pr-9']);

    const recorded = recorder();
    const github = await adapter(config([prs]), recorded.intake);
    const payload = JSON.stringify({
      action: 'labeled',
      repository: { full_name: 'owner/repo' },
      sender: { id: 4242, login: 'maintainer', type: 'User' },
      pull_request: { number: 9, state: 'open' },
      label: { id: 1, name: 'factory' },
    });
    await github.receiveWebhook(payload, sign(payload), 'delivery-label', 'pull_request');
    // Same inputs, labeller included, and the same item as the webhook's.
    expect(accepted?.bindings).toEqual(recorded.calls[0]?.bindings ?? []);
  });

  // Issue 8 only, whose add the reader records, so a pass reads nothing else.
  const limitedTo = (...logins: string[]) =>
    intake({
      selector: {
        kind: 'label.changed',
        actions: ['added'],
        repository: repo,
        subject: { kind: 'issue', number: 8 },
        predicates: [
          { field: 'label.name', equals: 'factory' },
          { field: 'label.actor.login', in: logins },
        ],
      },
    });

  test('a label read names the labellers its binding admits, and none when it admits all', async () => {
    const plugin = await labelSource([
      limitedTo('Maintainer', 'other'),
      intake({ bindingId: 'open' }),
      intake({
        bindingId: 'nobody',
        selector: {
          kind: 'label.changed',
          actions: ['added'],
          repository: repo,
          predicates: [
            { field: 'label.name', equals: 'factory' },
            { field: 'label.actor.login', in: ['a', 'B'] },
            { field: 'label.actor.login', equals: 'c' },
          ],
        },
      }),
      intake({
        bindingId: 'both',
        selector: {
          kind: 'label.changed',
          actions: ['added'],
          repository: repo,
          predicates: [
            { field: 'label.name', equals: 'factory' },
            { field: 'label.actor.login', in: ['a', 'B', 'b'] },
            { field: 'label.actor.login', in: ['b', 'c'] },
          ],
        },
      }),
    ]);
    expect(plugin.observedLabels?.reads).toEqual([
      { bindingId: 'factory-intake', repo, label: 'factory', labellers: ['Maintainer', 'other'] },
      { bindingId: 'open', repo, label: 'factory' },
      { bindingId: 'nobody', repo, label: 'factory', labellers: [] },
      { bindingId: 'both', repo, label: 'factory', labellers: ['B'] },
    ]);
  });

  test('a label added by someone the binding does not admit starts nothing and leaves no receipt', async () => {
    const read = {
      bindingId: 'factory-intake',
      repo,
      label: 'factory',
      seenSince: '2026-11-01T00:00:00Z',
    };
    const stranger = await (await labelSource([limitedTo('someone-else')])).observe?.({
      waits: [],
      labels: [read],
      forge: labelReader().forge,
    });
    // Not a refusal and not a failure: the add is simply not this binding's.
    expect(stranger?.labelAcceptances).toEqual([]);
    expect(stranger?.labelFailures).toEqual([]);
    // The labeller is `maintainer`; the binding names `MAINTAINER`.
    const listed = await (await labelSource([limitedTo('MAINTAINER')])).observe?.({
      waits: [],
      labels: [read],
      forge: labelReader().forge,
    });
    expect(listed?.labelAcceptances.map(entry => entry.acceptance.outcome)).toEqual(['matched']);

    // By webhook, the same: an add by another sender selects no binding.
    const recorded = recorder();
    const github = await adapter(config([limitedTo('MAINTAINER')]), recorded.intake);
    const labelled = (login: string) =>
      JSON.stringify({
        action: 'labeled',
        repository: { full_name: 'owner/repo' },
        sender: { id: 4242, login, type: 'User' },
        issue: { number: 8, state: 'open' },
        label: { id: 1, name: 'factory' },
      });
    for (const [delivery, login] of [
      ['by-stranger', 'stranger'],
      ['by-maintainer', 'maintainer'],
    ] as const) {
      const payload = labelled(login);
      await github.receiveWebhook(payload, sign(payload), delivery, 'issues');
    }
    expect(recorded.calls.map(call => [call.outcome, call.bindings.length])).toEqual([
      ['unmatched', 0],
      ['matched', 1],
    ]);
    expect(recorded.calls[0]?.evaluatedBindings).toMatchObject([
      { bindingId: 'factory-intake', status: 'unmatched' },
    ]);
  });

  test('a selector that names no kind observes issues and pull requests', async () => {
    const plugin = await labelSource([intake()]);
    const { forge, reads } = labelReader();
    const observed = await plugin.observe?.({
      waits: [],
      labels: [
        { bindingId: 'factory-intake', repo, label: 'factory', seenSince: '2026-11-01T00:00:00Z' },
      ],
      forge,
    });
    expect(reads).toEqual(['list factory', 'added issue 8', 'added pr 9', 'added issue 10']);
    expect(
      observed?.labelAcceptances.map(entry => [
        entry.acceptance.receipt.deliveryId,
        entry.acceptance.outcome,
      ])
    ).toEqual([
      ['observe:label:github.com/owner/repo#8:555:factory-intake', 'matched'],
      ['observe:label:github.com/owner/repo#9:556:factory-intake', 'matched'],
    ]);
  });
});

describe('GitHub source plugin label bindings, observed through the engine', () => {
  const repo = { host: 'github.com', path: 'owner/repo' };
  const later = () => new Date(Date.now() + 60_000).toISOString();
  const intake = (overrides: Record<string, unknown> = {}) =>
    binding({
      bindingId: 'intake',
      selector: {
        kind: 'label.changed',
        actions: ['added'],
        repository: repo,
        predicates: [{ field: 'label.name', equals: 'factory' }],
      },
      inputMapping: { number: { source: 'field', field: 'subject.number' } },
      item: { field: 'subject.number', prefix: 'issue-' },
      ...overrides,
    });
  const roots: string[] = [];
  afterAll(async () => {
    await Promise.all(roots.map(removeTempTree));
  });

  /**
   * One install: its receipts, the open labelled items with their latest add (issues unless
   * marked `pr`), and a pass.
   */
  function install() {
    const receipts = new Map<string, SourceReceiptAcceptance>();
    const issues = new Map<number, { id: string; at: string; kind?: 'pr' }>();
    // Open issues by when they were created, for opened-issue reads.
    const opened = new Map<number, string>();
    const reads: string[] = [];
    // Items whose label events the forge cannot read.
    const failing = new Set<number>();
    const known = { users: (_id: string) => true };
    const forge = {
      commitChecks: async (): Promise<never> => {
        throw new Error('no check read expected');
      },
      prReviews: async (): Promise<never> => {
        throw new Error('no review read expected');
      },
      prChecks: async (): Promise<never> => {
        throw new Error('no pull request checks read expected');
      },
      async issuesWithLabel(input: { repo: typeof repo; label: string }) {
        reads.push(`list ${input.label}`);
        return {
          ...input,
          items: [...issues].map(([number, entry]) => ({
            ref: { repo, number },
            kind: entry.kind ?? ('issue' as const),
            url: `https://github.com/owner/repo/issues/${String(number)}`,
            state: 'open' as const,
          })),
        };
      },
      async labelAdded(input: {
        repo: typeof repo;
        kind: 'issue' | 'pr';
        number: number;
        label: string;
      }) {
        reads.push(`added ${String(input.number)}`);
        if (failing.has(input.number)) throw new Error('events unavailable');
        const added = issues.get(input.number);
        return {
          subject: { kind: input.kind, ref: { repo, number: input.number } },
          name: input.label,
          added: added ? { id: added.id, at: added.at, actor: null } : null,
        };
      },
      async issuesOpened(input: { repo: typeof repo; since: string }) {
        reads.push(`opened since ${input.since}`);
        return {
          ...input,
          items: [...opened]
            .filter(([, createdAt]) => Date.parse(createdAt) >= Date.parse(input.since))
            .map(([number, createdAt]) => ({
              ref: { repo, number },
              kind: 'issue' as const,
              url: `https://github.com/owner/repo/issues/${String(number)}`,
              state: 'open' as const,
              createdAt,
              author: { host: 'github.com', id: '77', login: 'reporter', type: 'user' as const },
            })),
        };
      },
    };
    const pass = async (bindings: unknown[]) => {
      const root = await mkdtemp(join(tmpdir(), 'archon-label-observe-'));
      roots.push(root);
      const configPath = join(root, 'sources.json');
      await writeFile(
        configPath,
        JSON.stringify({
          version: 1,
          sources: [
            {
              sourceInstanceId: 'github-primary',
              module: join(import.meta.dir, 'source-plugin.ts'),
              config: { version: 1, host: 'github.com', bindings },
              observe: { everySeconds: 15 },
            },
          ],
        })
      );
      const sources = await loadWebhookSourcePlugins(configPath, {
        acceptReceipt: async input => {
          const deliveryId = input.receipt.deliveryId ?? input.receipt.id;
          const replay = receipts.has(deliveryId);
          if (!replay) receipts.set(deliveryId, input);
          return { receiptId: deliveryId, replay };
        },
        isKnownUser: async id => known.users(id),
        hasDeliveryReceipt: async (_source, deliveryId) => receipts.has(deliveryId),
        getReceipt: async id => {
          const found = [...receipts.values()].find(receipt => receipt.receipt.id === id);
          return found ? { occurredAt: found.receipt.occurredAt } : null;
        },
      });
      const observer = createItemWaitObserver({
        sources,
        store: {
          listOpenItemWaits: async () => [],
          getItem: async () => null,
          getWorkflowRun: async () => null,
          getCodebase: async () => null,
        },
        forge,
      });
      const [report] = (await observer?.pass(new Date())) ?? [];
      return report;
    };
    const matched = () =>
      [...receipts.values()]
        .filter(receipt => receipt.outcome === 'matched')
        .map(receipt => receipt.receipt.deliveryId);
    return { receipts, issues, opened, failing, reads, known, pass, matched };
  }

  test('an issue reopened after the first sight does not start the label it already had', async () => {
    const observed = install();
    // Issue 7 is closed when the binding is first seen, so the first pass lists nothing.
    await observed.pass([intake()]);
    observed.issues.set(7, { id: 'event-7', at: '2020-01-01T00:00:00Z' });
    expect((await observed.pass([intake()]))?.error).toBeUndefined();
    expect(observed.matched()).toEqual([]);
    // Removed and added again after the first sight, it starts.
    observed.issues.set(7, { id: 'event-8', at: later() });
    await observed.pass([intake()]);
    expect(observed.matched()).toEqual(['observe:label:github.com/owner/repo#7:event-8:intake']);
  });

  test('a label added while the first pass has a failed read starts once the read recovers', async () => {
    const observed = install();
    // Issue 5 carries the label before the binding is first seen, and its events fail to read.
    observed.issues.set(5, { id: 'event-5', at: '2020-01-01T00:00:00Z' });
    observed.failing.add(5);
    expect((await observed.pass([intake()]))?.error).toContain('events unavailable');
    // Issue 7 is labelled before the pass on which issue 5 reads again.
    observed.issues.set(7, { id: 'event-7', at: later() });
    observed.failing.clear();
    expect((await observed.pass([intake()]))?.error).toBeUndefined();
    expect(observed.matched()).toEqual(['observe:label:github.com/owner/repo#7:event-7:intake']);
  });

  const triage = (overrides: Record<string, unknown> = {}) =>
    binding({
      bindingId: 'triage',
      selector: { kind: 'issue.lifecycle', actions: ['opened'], repository: repo },
      inputMapping: { number: { source: 'field', field: 'subject.number' } },
      item: { field: 'subject.number', prefix: 'issue-' },
      ...overrides,
    });

  test('an issue opened after the binding is first seen starts once, also after a restart', async () => {
    const observed = install();
    // Issue 3 is open before the binding is first seen. The first pass reads no issues.
    observed.opened.set(3, '2020-01-01T00:00:00Z');
    expect((await observed.pass([triage()]))?.error).toBeUndefined();
    expect(observed.reads).toEqual([]);

    // Each pass is a new process, so the second one is also a restarted watch.
    observed.opened.set(9, later());
    expect((await observed.pass([triage()]))?.receipts).toEqual([
      'observe:issue-opened:github.com/owner/repo#9:triage',
    ]);
    const receipt = observed.receipts.get('observe:issue-opened:github.com/owner/repo#9:triage');
    expect(receipt?.bindings).toMatchObject([{ bindingId: 'triage', itemKey: 'issue-9' }]);
    expect(receipt?.receipt.sourceActor).toEqual({ source: 'github-primary', id: '77' });

    // Listed again, it is a replay and starts nothing; issue 3 never starts.
    expect((await observed.pass([triage()]))?.receipts).toEqual([]);
    expect(observed.matched()).toEqual(['observe:issue-opened:github.com/owner/repo#9:triage']);
  });

  test('every binding the source cannot observe is reported, with why', async () => {
    const observed = install();
    const comments = binding({
      bindingId: 'comments',
      selector: { kind: 'comment.changed', actions: ['created'], repository: repo },
      inputMapping: { number: { source: 'field', field: 'subject.number' } },
      item: { field: 'subject.number', prefix: 'issue-' },
    });
    const closing = triage({
      bindingId: 'closing',
      selector: { kind: 'issue.lifecycle', actions: ['closed'], repository: repo },
    });
    expect((await observed.pass([triage(), closing, comments]))?.unservedBindings).toEqual([
      { bindingId: 'closing', reason: 'only an opened issue is observed' },
      { bindingId: 'comments', reason: 'a comment.changed event is not observed' },
    ]);
  });

  test('changing the item mapping does not start an add already recorded', async () => {
    const observed = install();
    await observed.pass([intake()]);
    observed.issues.set(7, { id: 'event-7', at: later() });
    await observed.pass([intake()]);
    const remapped = intake({ item: { field: 'subject.number', prefix: 'ticket-' } });
    expect((await observed.pass([remapped]))?.receipts).toEqual([]);
    expect(observed.matched()).toHaveLength(1);
  });

  test('a binding that cannot start does not stop a new binding from being seen', async () => {
    const observed = install();
    const stale = intake({ runAsUserId: 'removed-user' });
    await observed.pass([stale]);
    observed.known.users = id => id !== 'removed-user';
    observed.issues.set(7, { id: 'event-7', at: later() });
    const fresh = intake({ bindingId: 'fresh' });
    expect((await observed.pass([stale, fresh]))?.error).toContain('unknown run-as user');
    // A label added after the fresh binding's first sight starts it.
    observed.issues.set(8, { id: 'event-8', at: later() });
    await observed.pass([stale, fresh]);
    expect(observed.matched()).toEqual(['observe:label:github.com/owner/repo#8:event-8:fresh']);
  });

  test('a label added to a pull request starts its binding once on the pull request', async () => {
    const observed = install();
    const prs = intake({
      selector: {
        kind: 'label.changed',
        actions: ['added'],
        repository: repo,
        predicates: [
          { field: 'label.name', equals: 'factory' },
          { field: 'subject.kind', equals: 'pr' },
        ],
      },
      item: { field: 'subject.number', prefix: 'pr-' },
    });
    // Pull request 6 has the label when the binding is first seen, so it starts nothing.
    observed.issues.set(6, { id: 'event-6', at: '2020-01-01T00:00:00Z', kind: 'pr' });
    await observed.pass([prs]);
    observed.issues.set(7, { id: 'event-7', at: later(), kind: 'pr' });
    observed.issues.set(8, { id: 'event-8', at: later() });
    observed.reads.length = 0;
    expect((await observed.pass([prs]))?.error).toBeUndefined();
    // Issue 8 is never read: the binding selects pull requests.
    expect(observed.reads).toEqual(['list factory', 'added 6', 'added 7']);
    expect(observed.matched()).toEqual(['observe:label:github.com/owner/repo#7:event-7:intake']);
    expect(
      observed.receipts.get('observe:label:github.com/owner/repo#7:event-7:intake')?.bindings
    ).toMatchObject([{ bindingId: 'intake', itemKey: 'pr-7' }]);
    // The same add on the next pass is a replay; removed and added again, it starts again.
    expect((await observed.pass([prs]))?.receipts).toEqual([]);
    observed.issues.set(7, { id: 'event-9', at: later(), kind: 'pr' });
    await observed.pass([prs]);
    expect(observed.matched()).toEqual([
      'observe:label:github.com/owner/repo#7:event-7:intake',
      'observe:label:github.com/owner/repo#7:event-9:intake',
    ]);
  });
});
