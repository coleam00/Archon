import { createHash, randomUUID } from 'node:crypto';
import type { z } from '@hono/zod-openapi';
import {
  type CommitChecksObservation,
  type ForgeEvent,
  isObservedOnlyEvent,
  admittedLabellers,
  eventRepo,
  mapForgeInputs,
  matchForgeEvent,
  predicateValues,
  readForgeEventField,
} from '@archon/forge';
import { normalizeGitHubWebhook } from './normalize-event';
import {
  branchCheckEvents,
  commitCheckEvents,
  type ObservedEvent,
  prCheckEvents,
  reviewEvents,
} from './observed-events';
export { githubSourceCapabilities as capabilities } from './normalize-event';
import type { JsonValue } from '@archon/workflows/output-ref';
import { sameWaitAbout } from '@archon/workflows/schemas/item-wait';
import {
  mappedItemKey,
  resourceStartBindingIntentSchema,
  type BindingWake,
  type ResourceStartBindingIntent,
  type SourceReceiptAcceptance,
  type SourceReceiptInput,
} from '@archon/workflows/schemas/resource-start';
import type {
  ObservedLabels,
  ObservedOpenedIssues,
  SourceObservation,
  UnservedBinding,
  WebhookSourcePlugin,
  WebhookSourcePluginFactory,
  WebhookSourceResult,
} from '@archon/workflows/webhook-source-plugin';
import {
  githubSourceBindingSchema,
  githubWebhookSourceConfigSchema,
  prHeadCheckout,
} from './source-config';
import { verifyGitHubWebhookSignature } from './webhook-signature';

type GitHubSourceBinding = z.infer<typeof githubSourceBindingSchema>;

type EvaluatedBinding = NonNullable<
  Extract<WebhookSourceResult, { status: 'received' }>['acceptance']['evaluatedBindings']
>[number];

/**
 * The wake a binding hands the engine: the value of its `about` field and the issue or pull
 * request the event names, which the engine matches against the open waits, and the rest as
 * configured. A wake about `branch.name` is about that branch (`{ branch }`), so it meets only
 * a wait about the branch; every other field, `pr.head.branch` and `pr.base.branch` included,
 * stays the text it always compared as, and the subject's repository. The plugin reads the values;
 * whether they meet a wait, and what the waiting run carries, is the engine's to resolve.
 */
function wakeOf(
  wake: NonNullable<z.infer<typeof githubSourceBindingSchema>['wake']>,
  event: ForgeEvent
): { wake: BindingWake } | { reason: string } {
  const { workflow, about: aboutField, ...carried } = wake;
  const about = readForgeEventField(event, aboutField.field);
  const kind = readForgeEventField(event, 'subject.kind');
  const number = readForgeEventField(event, 'subject.number');
  if (typeof about === 'string' && about !== '')
    return {
      wake: {
        ...carried,
        workflowName: workflow,
        about: aboutField.field === 'branch.name' ? { branch: about } : about,
        ...((kind === 'pr' || kind === 'issue') && typeof number === 'number'
          ? { subject: { kind, number }, repo: eventRepo(event) }
          : {}),
      },
    };
  const state = about === undefined || about === null || about === '' ? 'missing' : 'not text';
  return { reason: `Wake: field '${aboutField.field}' is ${state}` };
}

/** The start one configured binding makes of `event`, or why it makes none. */
function evaluateBinding(
  binding: z.infer<typeof githubSourceBindingSchema>,
  event: ForgeEvent
): { start: ResourceStartBindingIntent } | { skipped: EvaluatedBinding } {
  const bindingRevision = createHash('sha256').update(JSON.stringify(binding)).digest('hex');
  const { selector, inputMapping, item, wake, checkout, ...intent } = binding;
  // The item is mapped first, so a refusal past it says which item it was for.
  const itemKey = item ? mappedItemKey(item, readForgeEventField(event, item.field)) : undefined;
  // The binding as configured, no event input: a rejection keeps it to name and place it.
  const template = resourceStartBindingIntentSchema.parse({ ...intent, bindingRevision });
  const skipped = (status: EvaluatedBinding['status'], reason: string) => ({
    skipped: {
      bindingId: binding.bindingId,
      bindingRevision,
      status,
      reason,
      ...(itemKey?.ok === true ? { itemKey: itemKey.key } : {}),
      ...(status === 'rejected' ? { intent: template } : {}),
    },
  });
  if (!matchForgeEvent(selector, event)) return skipped('unmatched', 'selector_did_not_match');
  if (itemKey && !itemKey.ok) return skipped('rejected', `Item: ${itemKey.reason}`);
  const mapped = mapForgeInputs(inputMapping, event);
  if (!mapped.ok) return skipped('rejected', `Input '${mapped.input}': ${mapped.reason}`);
  const woken = wake ? wakeOf(wake, event) : undefined;
  if (woken && 'reason' in woken) return skipped('rejected', woken.reason);
  const prHead = prHeadCheckout(checkout, event);
  if ('reason' in prHead) return skipped('rejected', prHead.reason);
  // Field mappings carry event content; literal mappings are the operator's own values.
  const literalInputs: Record<string, JsonValue> = {};
  const eventInputs: Record<string, JsonValue> = {};
  for (const [name, value] of Object.entries(mapped.inputs))
    (inputMapping[name]?.source === 'field' ? eventInputs : literalInputs)[name] = value;
  return {
    start: resourceStartBindingIntentSchema.parse({
      ...template,
      launch: { ...binding.launch, inputs: { ...binding.launch.inputs, ...literalInputs } },
      eventInputs,
      ...(itemKey ? { itemKey: itemKey.key } : {}),
      ...(woken ? { wake: woken.wake } : {}),
      ...prHead,
    }),
  };
}

/** A delivery's starts, and the bindings it starts none for, each with why. */
function evaluateBindings(
  configuredBindings: z.infer<typeof githubSourceBindingSchema>[],
  event: ForgeEvent
) {
  const bindings: ResourceStartBindingIntent[] = [];
  const evaluatedBindings: EvaluatedBinding[] = [];
  for (const binding of configuredBindings) {
    const evaluated = evaluateBinding(binding, event);
    if ('start' in evaluated) bindings.push(evaluated.start);
    else evaluatedBindings.push(evaluated.skipped);
  }
  return { bindings, evaluatedBindings };
}

type GitHubSourceConfig = z.infer<typeof githubWebhookSourceConfigSchema>;
type ObserveInput = Parameters<NonNullable<WebhookSourcePlugin['observe']>>[0];
type ObservedWait = ObserveInput['waits'][number];
type ObservedWaitRef = SourceObservation['unserved'][number]['wait'];
/** A wait one read serves, through one of its bindings, with the run that left it. */
type Served = { wait: ObservedWaitRef; binding: GitHubSourceBinding; runId: string };

/**
 * What one forge read is for: the checks at a commit or at a branch's head, or a pull
 * request's reviews or checks. A branch target names no revision, so every wait on one branch
 * shares one read of whatever its head is.
 */
type ObserveTarget =
  | { kind: 'commit'; remote: string; revision: string }
  | { kind: 'branch-checks'; remote: string; branch: string }
  | { kind: 'pr-reviews'; remote: string; number: number }
  | { kind: 'pr-checks'; remote: string; number: number; revision: string };

/** Why a wait is not read: this source cannot serve it, or what it needs could not be read. */
type NotRead = { kind: 'unserved' | 'failed'; reason: string };
const unservedFor = (reason: string): NotRead => ({ kind: 'unserved', reason });

/** The pull request number an item key names under `binding`'s item mapping, if it names one. */
function prNumberOf(binding: GitHubSourceBinding, itemKey: string): number | undefined {
  if (binding.item?.field !== 'subject.number') return undefined;
  const prefix = binding.item.prefix ?? '';
  const rest = itemKey.startsWith(prefix) ? itemKey.slice(prefix.length) : '';
  const number = /^[1-9][0-9]*$/.test(rest) ? Number(rest) : NaN;
  return Number.isSafeInteger(number) ? number : undefined;
}

/** What `binding` reads to observe `wait`, or why it cannot. */
function targetOf(
  binding: GitHubSourceBinding,
  wait: ObservedWait & { remote: string }
): ObserveTarget | NotRead {
  const field = binding.wake?.about.field;
  if (binding.selector.kind === 'branch.checks.settled' && field === 'branch.name')
    return typeof wait.about === 'string'
      ? unservedFor('the wait is about a commit, not a branch')
      : { kind: 'branch-checks', remote: wait.remote, branch: wait.about.branch };
  if (typeof wait.about !== 'string')
    return unservedFor(
      `${binding.selector.kind} wakes about ${String(field)} are not about a branch`
    );
  if (binding.selector.kind === 'check.changed' && field === 'check.revision')
    return { kind: 'commit', remote: wait.remote, revision: wait.about };
  if (binding.selector.kind === 'review.changed' && field === 'review.commit')
    return prTarget(binding, wait, number => ({ kind: 'pr-reviews', remote: wait.remote, number }));
  // Settled checks are read at the wait's commit, not the head, so a push after the last
  // check finished does not lose them; the pull request only names the base.
  if (binding.selector.kind === 'checks.settled' && field === 'checks.revision') {
    const revision = wait.about;
    return prTarget(binding, wait, number => ({
      kind: 'pr-checks',
      remote: wait.remote,
      number,
      revision,
    }));
  }
  return unservedFor(`${binding.selector.kind} wakes about ${String(field)} are not observed`);
}

/**
 * A read through the pull request the wait names, as reviews and the checks a pull request's
 * base requires are: its subject, or the number its item key ends with.
 */
function prTarget(
  binding: GitHubSourceBinding,
  wait: ObservedWait,
  target: (number: number) => ObserveTarget
): ObserveTarget | NotRead {
  const { subject } = wait;
  const number = subject === null ? prNumberOf(binding, wait.itemKey) : subject.number;
  if (subject?.kind === 'issue' || number === undefined)
    return unservedFor(
      `the wait names no pull request, as its subject or as item '${wait.itemKey}'`
    );
  return target(number);
}

/**
 * Why a read's checks can never settle, or null: its required set is unknown, and
 * `settledChecks` settles nothing without one. A plugin released before
 * `requiredUnknownReason` answers null without a reason, so say why anyway, naming `whose`
 * required checks they are.
 */
function cannotSettle(
  observed: Pick<CommitChecksObservation, 'required' | 'requiredUnknownReason'>,
  whose: string
): string | null {
  return observed.required == null
    ? `the checks cannot settle: ${observed.requiredUnknownReason ?? `${whose} required checks are unknown`}`
    : null;
}

/**
 * The events one target's read makes, each with the key that makes it one delivery; for a
 * pull request's or a branch's checks, also why they cannot settle when the read knows.
 */
async function targetEvents(
  target: ObserveTarget,
  forge: ObserveInput['forge']
): Promise<{
  host: string;
  events: ObservedEvent[];
  cannotSettle: string | null;
  /**
   * Whether each waiting run gets its own delivery of a state. A branch wait waits for a
   * state, not for an event a webhook would send once: a run that waits again while the head
   * is still green, on the same item, must be woken by it too. Every other read delivers a
   * state once per item, as its webhook would.
   */
  perRun: boolean;
}> {
  if (target.kind === 'commit') {
    const observed = await forge.commitChecks({ remote: target.remote, revision: target.revision });
    return {
      host: observed.repo.host,
      events: commitCheckEvents(observed),
      cannotSettle: null,
      perRun: false,
    };
  }
  if (target.kind === 'branch-checks') {
    const observed = await forge.branchChecks({ remote: target.remote, branch: target.branch });
    return {
      host: observed.repo.host,
      events: branchCheckEvents(observed),
      cannotSettle: cannotSettle(observed, "the branch's"),
      perRun: true,
    };
  }
  if (target.kind === 'pr-checks') {
    const { remote, number, revision } = target;
    const observed = await forge.prChecks({ remote, number, revision });
    return {
      host: observed.ref.repo.host,
      events: prCheckEvents(observed),
      cannotSettle: cannotSettle(observed, "the base branch's"),
      perRun: false,
    };
  }
  const observed = await forge.prReviews({ remote: target.remote, number: target.number });
  return {
    host: observed.ref.repo.host,
    events: reviewEvents(observed),
    cannotSettle: null,
    perRun: false,
  };
}

/** What one wait's read admits, or why it cannot: its binding's start, or the reasons. */
function acceptancesForWait(
  sourceInstanceId: string,
  receivedAt: string,
  config: GitHubSourceConfig,
  { wait, binding, runId }: Served,
  read: Awaited<ReturnType<typeof targetEvents>>
): { acceptances: SourceReceiptAcceptance[]; unserved: SourceObservation['unserved'] } {
  if (read.host !== config.host)
    return {
      acceptances: [],
      unserved: [{ wait, reason: `the wait's repository is not on ${config.host}` }],
    };
  const recipient = read.perRun ? `${wait.itemKey}:${runId}` : wait.itemKey;
  const result = waitAcceptances(
    sourceInstanceId,
    receivedAt,
    { wait, binding, recipient },
    read.events
  );
  // Only a wait the read could not wake needs a reason; a settled one has its acceptance.
  if (result.acceptances.length === 0 && result.unserved.length === 0 && read.cannotSettle !== null)
    result.unserved.push({ wait, reason: read.cannotSettle });
  return result;
}

/**
 * The events a webhook would have delivered for the state each open wait names, and the
 * settled state of a pull request's checks or a branch head's, as acceptances of the bindings
 * that wake those waits.
 * Only a binding that wakes a wait is evaluated here: observing checks and reviews must not
 * start a binding nobody waits on, which would also start twice on an install that receives
 * webhooks too. No webhook carries `checks.settled` or `branch.checks.settled`, so a source
 * that receives webhooks serves them only by observing. (Label bindings start without a wait;
 * `observeLabels` handles them.) Each acceptance is for one binding and the wait's item, so
 * a wait that opens later on another item, or for another binding, is a new delivery and not
 * a replay of one made before it existed.
 */
async function observeWaits(
  sourceInstanceId: string,
  config: GitHubSourceConfig,
  { waits, forge, pinnedRead }: ObserveInput
): Promise<Omit<SourceObservation, 'labelAcceptances' | 'labelFailures' | 'openedIssueFailures'>> {
  const { targets, unserved, failed } = await planTargets(config, waits, pinnedRead);
  const acceptances: SourceReceiptAcceptance[] = [];
  const receivedAt = new Date().toISOString();
  for (const { target, served } of targets) {
    let read: Awaited<ReturnType<typeof targetEvents>>;
    try {
      read = await targetEvents(target, forge);
    } catch (error) {
      // One unreadable target does not stop the others.
      const reason = error instanceof Error ? error.message : String(error);
      for (const { wait } of served) failed.push({ wait, reason });
      continue;
    }
    for (const entry of served) {
      const result = acceptancesForWait(sourceInstanceId, receivedAt, config, entry, read);
      acceptances.push(...result.acceptances);
      unserved.push(...result.unserved);
    }
  }
  return { acceptances, unserved, failed };
}

/**
 * What `binding` reads to observe `wait`, why it cannot, or null when it is another project's.
 * A selector that pins a repository is read there, where its events come from (a fork clone's
 * bindings pin the upstream), as far as the engine says the wait's project owns it.
 */
async function plannedTarget(
  binding: GitHubSourceBinding,
  wait: ObservedWait & { remote: string },
  pinnedRead: ObserveInput['pinnedRead']
): Promise<ObserveTarget | NotRead | null> {
  const repo = binding.selector.repository;
  if (repo === undefined) return targetOf(binding, wait);
  const read = await pinnedRead({ wait, repo, cwd: binding.launch.cwd });
  if (read.kind === 'other-project') return null;
  if (read.kind === 'read') return targetOf(binding, { ...wait, remote: read.remote });
  return { kind: read.kind, reason: `binding '${binding.bindingId}': ${read.reason}` };
}

/**
 * Each read the waits need, with the waits and bindings it serves; the waits it cannot serve;
 * and those whose project's repositories could not be told.
 */
async function planTargets(
  config: GitHubSourceConfig,
  waits: ObserveInput['waits'],
  pinnedRead: ObserveInput['pinnedRead']
): Promise<{
  targets: { target: ObserveTarget; served: Served[] }[];
  unserved: SourceObservation['unserved'];
  failed: SourceObservation['failed'];
}> {
  const notRead: Pick<SourceObservation, NotRead['kind']> = { unserved: [], failed: [] };
  const targets = new Map<string, { target: ObserveTarget; served: Served[] }>();
  for (const wait of waits) {
    const ref = {
      workflowName: wait.workflowName,
      event: wait.event,
      about: wait.about,
      itemKey: wait.itemKey,
    };
    const bindings = config.bindings.filter(
      binding =>
        binding.wake?.workflow === wait.workflowName &&
        binding.wake.wait === wait.event &&
        // Past its deadline a wait is still read for settled checks only, of a pull request or
        // a branch: no webhook carries them. Checks and reviews keep their cutoff at the deadline.
        (wait.pastDeadline !== true || isObservedOnlyEvent(binding.selector.kind))
    );
    // Another source may serve a wait this one binds nothing to.
    if (bindings.length === 0) continue;
    const { remote } = wait;
    if (remote === null) {
      notRead.unserved.push({ wait: ref, reason: "the wait's project has no repository URL" });
      continue;
    }
    for (const binding of bindings) {
      const target = await plannedTarget(binding, { ...wait, remote }, pinnedRead);
      if (target === null) continue;
      if ('reason' in target) {
        notRead[target.kind].push({ wait: ref, reason: target.reason });
        continue;
      }
      const key = JSON.stringify(target);
      const entry = targets.get(key) ?? { target, served: [] };
      entry.served.push({ wait: ref, binding, runId: wait.runId });
      targets.set(key, entry);
    }
  }
  return { targets: [...targets.values()], ...notRead };
}

/** The acceptances one binding makes for one wait from what its target read, or why none. */
function waitAcceptances(
  sourceInstanceId: string,
  receivedAt: string,
  {
    wait,
    binding,
    recipient,
  }: { wait: ObservedWaitRef; binding: GitHubSourceBinding; recipient: string },
  events: readonly ObservedEvent[]
): { acceptances: SourceReceiptAcceptance[]; unserved: SourceObservation['unserved'] } {
  const acceptances: SourceReceiptAcceptance[] = [];
  const rejections = new Set<string>();
  const { wake } = binding;
  for (const { key, event } of events) {
    // An event about another value than the wait's (an older review) is not for it. Compared
    // as the engine compares them, through the wake the binding makes of the event.
    const woken = wake === undefined ? undefined : wakeOf(wake, event);
    if (woken === undefined || 'reason' in woken || !sameWaitAbout(woken.wake.about, wait.about))
      continue;
    const evaluated = evaluateBinding(binding, event);
    if ('skipped' in evaluated) {
      // The binding matched the event but cannot start on it, such as a mapped field the
      // event lacks: a webhook would record that reason, so the observation reports it. A
      // state it does not select (a check still running) would only be recorded unmatched.
      if (evaluated.skipped.status === 'rejected')
        rejections.add(
          `binding '${binding.bindingId}' rejects the event: ${evaluated.skipped.reason}`
        );
      continue;
    }
    acceptances.push({
      receipt: {
        id: randomUUID(),
        sourceInstanceId,
        // A persisted contract: one delivery per observed state, binding and item (and, for a
        // branch wait, waiting run; see `perRun`). A later pass that sees the same state is a
        // replay, which never meets a wait, so each state wakes an item's wait at most once per
        // binding, as its webhook would, even when the woken stage ends waiting at the same
        // commit again.
        deliveryId: `observe:${key}:${binding.bindingId}:${recipient}`,
        contentDigest: createHash('sha256').update(JSON.stringify(event)).digest('hex'),
        receivedAt,
        occurredAt: null,
        sourceActor: null,
      },
      outcome: 'matched',
      // Matched as its webhook's would be, and only against the wait on the item this
      // observation is for, which stays apart from any item the binding maps.
      bindings: [
        {
          ...evaluated.start,
          ...(evaluated.start.wake && {
            wake: { ...evaluated.start.wake, observedItemKey: wait.itemKey },
          }),
        },
      ],
    });
  }
  return { acceptances, unserved: [...rejections].map(reason => ({ wait, reason })) };
}

/**
 * The label reads this source's `label.changed` bindings name, one per label name with the
 * labellers its binding admits, and the label bindings it cannot observe, with why.
 */
function labelReadsOf(config: GitHubSourceConfig): ObservedLabels {
  const reads: ObservedLabels['reads'] = [];
  const unserved: NonNullable<ObservedLabels['unserved']> = [];
  for (const binding of config.bindings) {
    const { selector, bindingId } = binding;
    if (selector.kind !== 'label.changed') continue;
    const names = predicateValues(selector, 'label.name').flat();
    const labellers = admittedLabellers(selector);
    const read = labelReadOf(config, binding, names);
    if ('reason' in read) unserved.push({ bindingId, reason: read.reason });
    else
      for (const label of new Set(names))
        reads.push({ bindingId, repo: read.repo, label, ...(labellers && { labellers }) });
  }
  return { reads, unserved };
}

/**
 * The opened-issue reads this source's `issue.lifecycle` bindings name, one per binding,
 * with the opened-issue bindings it cannot observe; and, apart from those, the bindings of
 * a kind no observe read serves. A binding with `wake` is the wait observation's, which
 * reports per wait.
 */
function openedIssueReadsOf(config: GitHubSourceConfig): {
  opened: ObservedOpenedIssues;
  other: UnservedBinding[];
} {
  const reads: ObservedOpenedIssues['reads'] = [];
  const unserved: UnservedBinding[] = [];
  const other: UnservedBinding[] = [];
  for (const binding of config.bindings) {
    const { selector, bindingId } = binding;
    if (selector.kind === 'label.changed' || binding.wake !== undefined) continue;
    if (selector.kind !== 'issue.lifecycle') {
      // A source that receives webhooks gets these events by webhook.
      if (config.webhookSecretEnv === undefined)
        other.push({ bindingId, reason: `a ${selector.kind} event is not observed` });
      continue;
    }
    if (config.webhookSecretEnv !== undefined)
      unserved.push({
        bindingId,
        reason: 'this source receives webhooks; issue events arrive by webhook',
      });
    else if (!selector.actions.includes('opened'))
      unserved.push({ bindingId, reason: 'only an opened issue is observed' });
    else if (selector.repository === undefined)
      unserved.push({ bindingId, reason: 'the selector names no repository to list' });
    else if (selector.repository.host !== config.host)
      unserved.push({ bindingId, reason: `the selector's repository is not on ${config.host}` });
    else reads.push({ bindingId, repo: { host: config.host, path: selector.repository.path } });
  }
  return { opened: { reads, unserved }, other };
}

/**
 * The `issue.lifecycle` opened event a webhook would have carried for each issue an
 * opened-issue read lists. The engine hands a read on only after its first sight, from the
 * `since` it keeps, so every issue listed is new and starts its binding once. An issue
 * opened and closed between two passes is not listed. Without `openedIssues` (an engine
 * that predates them) nothing is read and the result has no `openedIssueFailures`, which
 * that engine would refuse.
 */
async function observeOpenedIssues(
  sourceInstanceId: string,
  config: GitHubSourceConfig,
  { openedIssues, forge }: ObserveInput
): Promise<
  Pick<SourceObservation, 'acceptances'> & Partial<Pick<SourceObservation, 'openedIssueFailures'>>
> {
  if (openedIssues === undefined) return { acceptances: [] };
  const acceptances: SourceReceiptAcceptance[] = [];
  const openedIssueFailures: SourceObservation['openedIssueFailures'] = [];
  const receivedAt = new Date().toISOString();
  for (const { bindingId, repo, since } of openedIssues) {
    const binding = config.bindings.find(entry => entry.bindingId === bindingId);
    if (binding === undefined) continue;
    let listed: Awaited<ReturnType<ObserveInput['forge']['issuesOpened']>>;
    try {
      listed = await forge.issuesOpened({ repo, since });
    } catch (error) {
      openedIssueFailures.push({ bindingId, reason: errorText(error) });
      continue;
    }
    for (const issue of listed.items) {
      const result = openedIssueAcceptance(sourceInstanceId, receivedAt, binding, repo, issue);
      if (result === undefined) continue;
      if (result.kind === 'failed') openedIssueFailures.push({ bindingId, reason: result.reason });
      else acceptances.push(result.acceptance);
    }
  }
  return { acceptances, openedIssueFailures };
}

type OpenedIssue = Awaited<ReturnType<ObserveInput['forge']['issuesOpened']>>['items'][number];

/**
 * The acceptance one opened issue makes for one binding; why the binding rejects it; or
 * nothing, when the binding does not select the event.
 */
function openedIssueAcceptance(
  sourceInstanceId: string,
  receivedAt: string,
  binding: GitHubSourceBinding,
  repo: { host: string; path: string },
  issue: OpenedIssue
):
  | { kind: 'accepted'; acceptance: SourceReceiptAcceptance }
  | { kind: 'failed'; reason: string }
  | undefined {
  const event = {
    kind: 'issue.lifecycle',
    action: 'opened',
    issue: { repo, number: issue.ref.number },
    state: issue.state,
  } satisfies ForgeEvent;
  const evaluated = evaluateBinding(binding, event);
  if ('skipped' in evaluated)
    return evaluated.skipped.status === 'rejected'
      ? {
          kind: 'failed',
          reason: `issue ${String(issue.ref.number)}: the binding rejects the event: ${evaluated.skipped.reason}`,
        }
      : undefined;
  const acceptance: SourceReceiptAcceptance = {
    receipt: {
      id: randomUUID(),
      sourceInstanceId,
      // A persisted contract: one delivery per issue and binding, so an issue listed again,
      // by a later pass or a restarted process, is a replay and starts once.
      deliveryId: `observe:issue-opened:${repo.host}/${repo.path}#${String(issue.ref.number)}:${binding.bindingId}`,
      contentDigest: createHash('sha256').update(JSON.stringify(event)).digest('hex'),
      receivedAt,
      occurredAt: issue.createdAt,
      sourceActor: issue.author == null ? null : { source: sourceInstanceId, id: issue.author.id },
    },
    outcome: 'matched',
    bindings: [evaluated.start],
  };
  return { kind: 'accepted', acceptance };
}

/** The repository a label binding lists, or why it cannot be observed. */
function labelReadOf(
  config: GitHubSourceConfig,
  binding: GitHubSourceBinding,
  names: readonly string[]
): { repo: { host: string; path: string } } | { reason: string } {
  const { selector } = binding;
  // Observing as well would start it twice: by the webhook's delivery and by this read.
  if (config.webhookSecretEnv !== undefined)
    return { reason: 'this source receives webhooks; label events arrive by webhook' };
  if (selector.kind !== 'label.changed' || !selector.actions.includes('added'))
    return { reason: 'only an added label is observed' };
  if (binding.wake !== undefined) return { reason: 'a label wake is not observed' };
  if (selector.repository === undefined)
    return { reason: 'the selector names no repository to list' };
  if (selector.repository.host !== config.host)
    return { reason: `the selector's repository is not on ${config.host}` };
  if (names.length === 0) return { reason: 'the selector names no label' };
  return { repo: { host: config.host, path: selector.repository.path } };
}

type LabelRead = ObserveInput['labels'][number];
type LabelledItem = Awaited<ReturnType<ObserveInput['forge']['issuesWithLabel']>>['items'][number];

/**
 * Whether the selector's `subject` and `subject.kind` predicates admit this listed item,
 * compared as `matchForgeEvent` compares them. A label-event read costs one request per
 * item, and the selector may already rule some out, such as every issue for a binding on
 * pull requests. It must never admit less than the match; `evaluateBinding` still decides.
 */
function admitsSubject(selector: GitHubSourceBinding['selector'], item: LabelledItem): boolean {
  const { subject, predicates = [] } = selector;
  if (subject && (subject.kind !== item.kind || subject.number !== item.ref.number)) return false;
  return predicates.every(predicate =>
    predicate.field !== 'subject.kind'
      ? true
      : predicate.equals !== undefined
        ? predicate.equals === item.kind
        : predicate.in?.includes(item.kind) === true
  );
}

type LabelFailure = SourceObservation['labelFailures'][number];

const errorText = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

/**
 * The label events a webhook would have carried for the open issues and pull requests each
 * read lists that the binding's selector admits: one `label.changed` added event per item,
 * with the forge's own label-added event. On a read's first sight every one is recorded
 * unmatched, and after it so is an add older than that sight, so a label already on an
 * item when the binding is first seen starts nothing, even on an item reopened later. Only
 * state is seen: a label added and removed between two passes is never read.
 */
async function observeLabels(
  sourceInstanceId: string,
  config: GitHubSourceConfig,
  { labels, forge }: ObserveInput
): Promise<Pick<SourceObservation, 'labelAcceptances' | 'labelFailures'>> {
  const labelAcceptances: SourceObservation['labelAcceptances'] = [];
  const labelFailures: LabelFailure[] = [];
  const receivedAt = new Date().toISOString();
  for (const read of labels) {
    const { bindingId, label, repo } = read;
    const binding = config.bindings.find(entry => entry.bindingId === bindingId);
    if (binding === undefined) continue;
    let listed: Awaited<ReturnType<ObserveInput['forge']['issuesWithLabel']>>;
    try {
      listed = await forge.issuesWithLabel({ repo, label });
    } catch (error) {
      labelFailures.push({ bindingId, label, reason: errorText(error) });
      continue;
    }
    // The list holds issues and pull requests; read only those the selector can match.
    for (const item of listed.items.filter(entry => admitsSubject(binding.selector, entry))) {
      const result = await labelAcceptance(sourceInstanceId, receivedAt, binding, read, {
        kind: item.kind,
        number: item.ref.number,
        forge,
      });
      if (result?.kind === 'failed') labelFailures.push(result.failure);
      else if (result?.kind === 'accepted')
        labelAcceptances.push({ bindingId, label, acceptance: result.acceptance });
    }
  }
  return { labelAcceptances, labelFailures };
}

/**
 * The acceptance one read makes for one labelled issue or pull request; why it cannot, as a
 * failure; or nothing, when the binding does not select the event.
 */
async function labelAcceptance(
  sourceInstanceId: string,
  receivedAt: string,
  binding: GitHubSourceBinding,
  read: LabelRead,
  {
    kind,
    number,
    forge,
  }: { kind: LabelledItem['kind']; number: number; forge: ObserveInput['forge'] }
): Promise<
  | { kind: 'accepted'; acceptance: SourceReceiptAcceptance }
  | { kind: 'failed'; failure: LabelFailure }
  | undefined
> {
  const { bindingId, label, repo } = read;
  const failure = (reason: string) => ({
    kind: 'failed' as const,
    failure: { bindingId, label, number, reason },
  });
  let added: Awaited<ReturnType<ObserveInput['forge']['labelAdded']>>['added'];
  try {
    ({ added } = await forge.labelAdded({ repo, kind, number, label }));
  } catch (error) {
    return failure(errorText(error));
  }
  // Without the forge's event there is no identity for this add; never invent one.
  if (added === null) return failure('the forge records no add');
  const event = {
    kind: 'label.changed',
    action: 'added',
    subject: { kind, ref: { repo, number } },
    // The list does not carry the label's own id.
    label: { name: label, id: null },
    actor: added.actor,
  } satisfies ForgeEvent;
  const evaluated = evaluateBinding(binding, event);
  if ('skipped' in evaluated && evaluated.skipped.status !== 'rejected') return undefined;
  const receipt: SourceReceiptInput = {
    id: randomUUID(),
    sourceInstanceId,
    // A persisted contract: one delivery per label add and binding. The forge's event id
    // makes a remove and re-add a new delivery; the same add read on a later pass is a
    // replay, so it starts once. A forge numbers issues and pull requests in one sequence
    // per repository, so the number needs no kind. The item key is not part of it: a binding whose item
    // mapping changes must not start an add it has already recorded.
    deliveryId: `observe:label:${repo.host}/${repo.path}#${String(number)}:${added.id}:${bindingId}`,
    contentDigest: createHash('sha256').update(JSON.stringify(event)).digest('hex'),
    receivedAt,
    occurredAt: added.at,
    sourceActor: added.actor === null ? null : { source: sourceInstanceId, id: added.actor.id },
  };
  // The two clocks are the forge's and this host's, so an add within their skew of the
  // first sight can fall on either side of it.
  const seen = read.seenSince === null || Date.parse(added.at) < Date.parse(read.seenSince);
  if (seen)
    return {
      kind: 'accepted',
      acceptance: {
        receipt,
        outcome: 'unmatched',
        reason: 'label was on the item when the binding was first observed',
        bindings: [],
      },
    };
  // Each add is its own event, so only removing and adding the label again brings it back.
  const route = { kind: 'readd_label', label } as const;
  // A refused add is recorded once, as a webhook delivery's refusal is: its receipt names
  // the refused binding and why, so it is not read and reported again on every pass.
  if ('skipped' in evaluated)
    return {
      kind: 'accepted',
      acceptance: {
        receipt,
        outcome: 'unmatched',
        reason: 'the binding rejects the event',
        bindings: [],
        evaluatedBindings: [evaluated.skipped],
        route,
      },
    };
  return {
    kind: 'accepted',
    acceptance: { receipt, outcome: 'matched', bindings: [evaluated.start], route },
  };
}

/** Configured source plugins run as trusted operator-installed code. */
const createGitHubWebhookSource: WebhookSourcePluginFactory = ({
  sourceInstanceId,
  config: rawConfig,
}) => {
  const parsed = githubWebhookSourceConfigSchema.safeParse(rawConfig);
  if (!parsed.success) throw new Error('Invalid GitHub source plugin configuration');
  const config = parsed.data;
  const secret =
    config.webhookSecretEnv === undefined ? undefined : process.env[config.webhookSecretEnv];
  if (config.webhookSecretEnv !== undefined && !secret)
    throw new Error('GitHub source plugin webhook secret is unavailable');
  const { opened, other } = openedIssueReadsOf(config);
  return {
    observedLabels: labelReadsOf(config),
    observedOpenedIssues: opened,
    unservedBindings: other,
    // No webhook carries settled checks, so their waits are still read past the deadline.
    pastDeadlineWakes: config.bindings.flatMap(({ wake, selector }) =>
      wake !== undefined && isObservedOnlyEvent(selector.kind)
        ? [{ workflow: wake.workflow, wait: wake.wait }]
        : []
    ),
    async observe(input) {
      const waits = await observeWaits(sourceInstanceId, config, input);
      const labels = await observeLabels(sourceInstanceId, config, input);
      const issues = await observeOpenedIssues(sourceInstanceId, config, input);
      return {
        ...waits,
        ...labels,
        ...issues,
        acceptances: [...waits.acceptances, ...issues.acceptances],
      };
    },
    async receive(request): Promise<WebhookSourceResult> {
      if (
        secret === undefined ||
        !verifyGitHubWebhookSignature(
          request.body,
          request.headers['x-hub-signature-256'] ?? '',
          secret
        )
      )
        return { status: 'rejected', reason: 'unauthenticated' };
      const delivery = {
        deliveryId: request.headers['x-github-delivery'] ?? null,
        eventName: request.headers['x-github-event'],
        contentDigest: createHash('sha256').update(request.body).digest('hex'),
        receivedAt: request.receivedAt,
      };
      const receipt: SourceReceiptInput = {
        id: randomUUID(),
        sourceInstanceId: sourceInstanceId,
        deliveryId: delivery.deliveryId,
        contentDigest: delivery.contentDigest,
        receivedAt: delivery.receivedAt,
        occurredAt: null,
        sourceActor: null,
      };
      let payload: unknown;
      try {
        payload = JSON.parse(request.body) as unknown;
      } catch {
        return {
          status: 'received',
          acceptance: { receipt, outcome: 'malformed', reason: 'invalid_json', bindings: [] },
        };
      }
      const normalized = normalizeGitHubWebhook(payload, {
        sourceInstanceId: sourceInstanceId,
        deliveryId: delivery.deliveryId,
        contentDigest: delivery.contentDigest,
        receivedAt: delivery.receivedAt,
        host: config.host,
        eventName: delivery.eventName ?? '',
      });
      if (normalized.status !== 'normalized') {
        return {
          status: 'received',
          acceptance: {
            receipt,
            outcome: normalized.status,
            reason: normalized.reason,
            bindings: [],
          },
        };
      }
      receipt.occurredAt = normalized.envelope.occurredAt;
      if (normalized.envelope.sourceActor) {
        receipt.sourceActor = {
          source: sourceInstanceId,
          id: normalized.envelope.sourceActor.id,
        };
      }
      const { bindings, evaluatedBindings } = evaluateBindings(
        config.bindings,
        normalized.envelope.event
      );
      const [first, ...rest] = bindings;
      return {
        status: 'received',
        acceptance: {
          receipt,
          evaluatedBindings,
          // GitHub redelivers a delivery under its id, which maps the event again.
          ...(delivery.deliveryId === null
            ? {}
            : { route: { kind: 'redeliver', deliveryId: delivery.deliveryId } }),
          ...(first
            ? { outcome: 'matched', bindings: [first, ...rest] }
            : { outcome: 'unmatched', bindings: [] }),
        },
      };
    },
  };
};

export default createGitHubWebhookSource;
