/**
 * The GitHub source plugin's configuration and its one check of a binding, apart from the
 * plugin so that a reader that must not bundle the plugin (the CLI's `pack bindings`) checks a
 * binding by the plugin's own rules rather than a copy of them. It also reads the pull request
 * a `checkout: pr-head` binding starts on, beside the rules for that field.
 */
import { isAbsolute } from 'node:path';
import { z } from '@hono/zod-openapi';
import {
  createForgeInputBindingSchema,
  createForgeBindingSchema,
  forgeEventFieldSchema,
  forgeEventSelectorSchema,
  isForgeEventFieldAvailable,
  readForgeEventField,
  type ForgeEvent,
  type ForgeEventSelector,
  type PrRef,
} from '@archon/forge';
import type { EventSourceEntry } from '@archon/core/workflows/event-files';
import { jsonValueSchema } from '@archon/workflows/output-ref';
import {
  bindingWakeSchema,
  itemMappingSchema,
  resourceStartBindingIntentSchema,
} from '@archon/workflows/schemas/resource-start';
import { eventDerivedIntentMask } from '@archon/workflows/schemas/event-derived-intent';
import type {
  BindingProblem,
  ConfiguredBinding,
  SplitSourceConfig,
} from '@archon/workflows/webhook-source-plugin';

export const githubSourceBindingSchema = resourceStartBindingIntentSchema
  .omit({
    bindingRevision: true,
    ...eventDerivedIntentMask,
    itemKey: true,
    wake: true,
    // Only an asks-settled binding grants a limit one more start.
    grants: true,
  })
  .extend({
    selector: forgeEventSelectorSchema,
    inputMapping: z.record(z.string(), createForgeInputBindingSchema(jsonValueSchema)),
    item: itemMappingSchema.extend({ field: forgeEventFieldSchema }).optional(),
    /**
     * Wake the open wait `wait` a run of `workflow` left on an item of this binding's
     * project, when the event's `about` field holds exactly the value the wait names; the
     * engine matches it when it accepts the receipt. The met wait is passed as input `input`
     * when set. An event that names its subject (an issue or pull request) matches only a
     * wait on the item `item` maps it to, or, with no `item`, only a wait that names the same
     * subject, on whichever item it is: a commit does not name a pull request. A check event
     * names no single subject, so it matches only a wait that names none. Whatever the event, a
     * remote of the launch checkout must point at its repository. `inputs` maps inputs from the
     * run that left the met wait (`{ input }`) and the item's answers (`{ item: answers }`),
     * and `checkout: waiting-run` starts the stage in the checkout that run recorded; the
     * engine reads both when it matches the wait.
     */
    wake: z
      .object({
        workflow: z.string().min(1),
        wait: z.string().min(1),
        about: z.object({ field: forgeEventFieldSchema }).strict(),
        input: bindingWakeSchema.shape.input,
        inputs: bindingWakeSchema.shape.inputs,
        checkout: bindingWakeSchema.shape.checkout,
      })
      .strict()
      .optional(),
    /**
     * `pr-head` starts the stage in a checkout of its own at the head of the pull request
     * the event is about, read through the forge's `pr.head` when the start is prepared.
     * Its HEAD is detached and no branch of it tracks the contributor's, so an ordinary
     * `git push` sends nothing there; it is not a sandbox against an explicit push.
     */
    checkout: z.literal('pr-head').optional(),
  });

export type GitHubSourceBinding = z.infer<typeof githubSourceBindingSchema>;

/** True when every event `selector` matches is about a pull request. */
function selectsOnlyPullRequests(selector: ForgeEventSelector): boolean {
  if (
    selector.kind === 'pr.lifecycle' ||
    selector.kind === 'review.changed' ||
    selector.kind === 'checks.settled' ||
    selector.subject?.kind === 'pr'
  )
    return true;
  return (selector.predicates ?? []).some(
    predicate =>
      predicate.field === 'subject.kind' &&
      (predicate.equals === 'pr' || (predicate.in?.every(kind => kind === 'pr') ?? false))
  );
}

/** Why a binding's `checkout: pr-head` cannot start on a pull request's head. */
function prHeadProblems(binding: GitHubSourceBinding): { path: string[]; message: string }[] {
  if (binding.checkout === undefined) return [];
  const problems: { path: string[]; message: string }[] = [];
  if (!selectsOnlyPullRequests(binding.selector))
    problems.push({
      path: ['selector'],
      message: 'checkout: pr-head needs a selector that matches only pull requests',
    });
  if (binding.wake?.checkout !== undefined)
    problems.push({ path: ['wake', 'checkout'], message: 'a binding takes one checkout' });
  if (binding.launch.isolation.kind !== 'default')
    problems.push({
      path: ['launch', 'isolation'],
      message: "with checkout, isolation must be left out: the engine picks the start's lane",
    });
  return problems;
}

/**
 * The pull request a binding with `checkout` starts on: the one `event` is about, or why
 * there is none. A binding without `checkout` starts on none.
 */
export function prHeadCheckout(
  checkout: GitHubSourceBinding['checkout'],
  event: ForgeEvent
): { checkoutPr?: PrRef } | { reason: string } {
  if (checkout === undefined) return {};
  const host = readForgeEventField(event, 'repository.host');
  const path = readForgeEventField(event, 'repository.path');
  const number = readForgeEventField(event, 'subject.number');
  if (
    readForgeEventField(event, 'subject.kind') !== 'pr' ||
    typeof host !== 'string' ||
    typeof path !== 'string' ||
    typeof number !== 'number'
  )
    return { reason: 'checkout: pr-head: the event names no pull request' };
  return { checkoutPr: { repo: { host, path }, number } };
}

/** Why a binding's `wake` cannot be read against its selector, by path within the binding. */
function wakeProblems(binding: GitHubSourceBinding): { path: string[]; message: string }[] {
  const { wake, selector } = binding;
  if (wake === undefined) return [];
  const problems: { path: string[]; message: string }[] = [];
  if (!isForgeEventFieldAvailable(selector.kind, wake.about.field))
    problems.push({
      path: ['wake', 'about', 'field'],
      message: `${wake.about.field} is unavailable for ${selector.kind}`,
    });
  if (wake.input !== undefined && Object.hasOwn(binding.inputMapping, wake.input))
    problems.push({
      path: ['wake', 'input'],
      message: `input '${wake.input}' is also mapped from the event; name the met wait's input once`,
    });
  for (const name of Object.keys(wake.inputs ?? {}))
    if (Object.hasOwn(binding.inputMapping, name) || name === wake.input)
      problems.push({
        path: ['wake', 'inputs', name],
        message: `input '${name}' is also mapped from the event or the met wait; map it once`,
      });
  if (wake.checkout !== undefined && binding.launch.isolation.kind !== 'default')
    problems.push({
      path: ['launch', 'isolation'],
      message: "with checkout, isolation must be left out: the engine picks the start's lane",
    });
  return problems;
}

export const githubWebhookSourceConfigSchema = z
  .object({
    version: z.literal(1),
    /** Unset for a source that only observes waits: it then receives no webhook. */
    webhookSecretEnv: z.string().min(1).optional(),
    host: z.literal('github.com'),
  })
  .strict();

/**
 * The source an install gets with its first GitHub binding, when it has none that can take it:
 * it polls, so it needs no webhook, and one serves every repository.
 */
export const defaultGithubSource = {
  version: 1,
  sourceInstanceId: 'github',
  module: 'archon:github',
  observe: { everySeconds: 60 },
  config: { version: 1, host: 'github.com' } satisfies z.input<
    typeof githubWebhookSourceConfigSchema
  >,
} satisfies EventSourceEntry;

const mappingSchema = createForgeBindingSchema(jsonValueSchema);

/** Why a binding of the right shape cannot be read, by path within it. */
function bindingProblems(binding: GitHubSourceBinding): { path: PropertyKey[]; message: string }[] {
  const mapping = mappingSchema.safeParse({
    selector: binding.selector,
    inputs: binding.inputMapping,
  });
  return [
    ...(mapping.success ? [] : mapping.error.issues),
    ...(binding.item && !isForgeEventFieldAvailable(binding.selector.kind, binding.item.field)
      ? [
          {
            path: ['item', 'field'],
            message: `${binding.item.field} is unavailable for ${binding.selector.kind}`,
          },
        ]
      : []),
    ...wakeProblems(binding),
    ...prHeadProblems(binding),
    ...(isAbsolute(binding.launch.cwd)
      ? []
      : [{ path: ['launch', 'cwd'], message: 'Expected an absolute execution path' }]),
  ];
}

const problemAt = (
  root: string,
  path: readonly PropertyKey[],
  message: string
): BindingProblem => ({
  path: [root, ...path].map(String).join('.'),
  message,
});

/**
 * `binding` with what the user chose applied: `label` takes the place of its `label.name`
 * predicates, and `labellers` is ANDed after its own predicates, so a pack's own limit still
 * holds. The labellers come last: `splitSourceConfig` lifts them from there, and the
 * binding's revision hashes the predicates in order.
 */
function withSettings(
  binding: GitHubSourceBinding,
  { label, labellers }: NonNullable<ConfiguredBinding['settings']>
): GitHubSourceBinding {
  const own = binding.selector.predicates ?? [];
  const named =
    label === undefined
      ? own
      : [
          { field: 'label.name' as const, equals: label },
          ...own.filter(predicate => predicate.field !== 'label.name'),
        ];
  return {
    ...binding,
    selector: {
      ...binding.selector,
      predicates: [
        ...named,
        ...(labellers === undefined
          ? []
          : [{ field: 'label.actor.login' as const, in: labellers }]),
      ],
    },
  };
}

/**
 * One configured binding as the plugin runs it, its settings applied, or every problem that
 * refuses it. Each binding is checked alone, so a broken one stops no other.
 */
export function githubSourceBinding({
  binding: raw,
  settings,
}: ConfiguredBinding): { binding: GitHubSourceBinding } | { refused: BindingProblem[] } {
  const parsed = githubSourceBindingSchema.safeParse(raw);
  if (!parsed.success)
    return {
      refused: parsed.error.issues.map(issue => problemAt('binding', issue.path, issue.message)),
    };
  const chosen = Object.entries(settings ?? {}).flatMap(([name, value]) =>
    value === undefined ? [] : [name]
  );
  if (chosen.length > 0 && parsed.data.selector.kind !== 'label.changed')
    return {
      refused: chosen.map(name =>
        problemAt('settings', [name], `a ${parsed.data.selector.kind} binding has no label to set`)
      ),
    };
  // Parsed again, so a set binding has the key order, and so the revision, of a written one.
  const effective =
    settings === undefined || chosen.length === 0
      ? parsed
      : githubSourceBindingSchema.safeParse(withSettings(parsed.data, settings));
  const problems = effective.success ? bindingProblems(effective.data) : effective.error.issues;
  if (!effective.success || problems.length > 0)
    return { refused: problems.map(({ path, message }) => problemAt('binding', path, message)) };
  return { binding: effective.data };
}

const heldBindingsSchema = z.looseObject({
  bindings: z.array(z.looseObject({ bindingId: z.string().min(1) })),
});
const labellersPredicateSchema = z
  .object({
    field: z.literal('label.actor.login'),
    in: z.array(z.string().min(1)).min(1),
  })
  .strict();

/**
 * A config that held its bindings as the config and the bindings now passed apart. A last
 * `label.actor.login` predicate that lists logins is what `pack bindings --labellers` wrote,
 * so it becomes the binding's `labellers` setting; applied again it gives the same binding.
 */
export const splitSourceConfig: SplitSourceConfig = raw => {
  const { bindings, ...config } = heldBindingsSchema.parse(raw);
  return {
    config,
    bindings: bindings.map(binding => {
      const selector = z
        .looseObject({ kind: z.literal('label.changed'), predicates: z.array(z.unknown()).min(1) })
        .safeParse(binding.selector);
      const last = selector.success
        ? labellersPredicateSchema.safeParse(selector.data.predicates.at(-1))
        : undefined;
      if (!selector.success || !last?.success) return { binding };
      const { predicates, ...rest } = selector.data;
      const own = predicates.slice(0, -1);
      return {
        binding: {
          ...binding,
          selector: { ...rest, ...(own.length > 0 ? { predicates: own } : {}) },
        },
        settings: { labellers: last.data.in },
      };
    }),
  };
};
