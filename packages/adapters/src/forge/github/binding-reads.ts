/**
 * Which observe read, if any, serves a GitHub binding, and so whether the read or the signed
 * delivery starts it. The one owner of that answer: what `observe` reads, what `receive`
 * leaves to it, and which bindings are reported as not observed all come from here.
 */
import {
  admittedLabellers,
  type ForgeEvent,
  isObservedOnlyEvent,
  predicateValues,
} from '@archon/forge';
import type {
  ConfiguredBinding,
  DescribedBinding,
  SourceBindingDescription,
  WebhookSourcePlugin,
} from '@archon/workflows/webhook-source-plugin';
import { shellWord } from '@archon/paths/shell-word';
import type { z } from 'zod';
import { githubRemoteAliases } from './api';
import {
  type GitHubSourceBinding,
  githubSourceBinding,
  type githubWebhookSourceConfigSchema,
} from './source-config';

export type { GitHubSourceBinding } from './source-config';
/** A source's configuration with the bindings it runs, each already checked. */
export type GitHubSourceConfig = z.infer<typeof githubWebhookSourceConfigSchema> & {
  bindings: readonly GitHubSourceBinding[];
};

/** What an observed wait's read is of: see `targetOf`. */
export type WaitRead = 'commit' | 'branch-checks' | 'pr-reviews' | 'pr-checks';

export type BindingRead =
  /** The open items carrying one of `names`, and who added it. */
  | { kind: 'label'; repo: { host: string; path: string }; names: string[] }
  /** The issues newly opened in the repository. */
  | { kind: 'opened-issues'; repo: { host: string; path: string } }
  /** What each open wait the binding wakes names. */
  | { kind: 'wait'; target: WaitRead }
  | { kind: 'none'; reason: string };

const none = (reason: string): BindingRead => ({ kind: 'none', reason });

/** The read that serves `binding`, or why none does. */
export function readServing(config: GitHubSourceConfig, binding: GitHubSourceBinding): BindingRead {
  const { selector } = binding;
  if (selector.kind === 'label.changed') return labelRead(config, binding);
  if (binding.wake !== undefined) return waitRead(config, binding, binding.wake.about.field);
  if (selector.kind !== 'issue.lifecycle') return none(`a ${selector.kind} event is not observed`);
  if (!selector.actions.includes('opened')) return none('only an opened issue is observed');
  const repo = listedRepo(config, binding);
  return 'reason' in repo ? none(repo.reason) : { kind: 'opened-issues', repo };
}

function labelRead(config: GitHubSourceConfig, binding: GitHubSourceBinding): BindingRead {
  const { selector } = binding;
  if (!(selector.actions as readonly string[]).includes('added'))
    return none('only an added label is observed');
  if (binding.wake !== undefined) return none('a label wake is not observed');
  const repo = listedRepo(config, binding);
  if ('reason' in repo) return none(repo.reason);
  const names = [...new Set(predicateValues(selector, 'label.name').flat())];
  return names.length === 0 ? none('the selector names no label') : { kind: 'label', repo, names };
}

/** The repository a list read is of, or why there is none. */
function listedRepo(
  config: GitHubSourceConfig,
  { selector: { repository } }: GitHubSourceBinding
): { host: string; path: string } | { reason: string } {
  if (repository === undefined) return { reason: 'the selector names no repository to list' };
  if (repository.host !== config.host)
    return { reason: `the selector's repository is not on ${config.host}` };
  return { host: config.host, path: repository.path };
}

const WAIT_READS: Partial<Record<GitHubSourceBinding['selector']['kind'], [string, WaitRead]>> = {
  'check.changed': ['check.revision', 'commit'],
  'branch.checks.settled': ['branch.name', 'branch-checks'],
  'review.changed': ['review.commit', 'pr-reviews'],
  'checks.settled': ['checks.revision', 'pr-checks'],
};

function waitRead(
  config: GitHubSourceConfig,
  { selector: { kind }, item }: GitHubSourceBinding,
  field: string
): BindingRead {
  const [about, target] = WAIT_READS[kind] ?? [];
  if (target === undefined || about !== field)
    return none(`${kind} wakes about ${field} are not observed`);
  // Such a wait is readable only when it names its pull request itself, so a source that
  // takes deliveries, which serve every such wait, leaves the binding to them.
  if (
    target === 'pr-reviews' &&
    config.webhookSecretEnv !== undefined &&
    item !== undefined &&
    item.field !== 'subject.number'
  )
    return none("the binding's item is not mapped from the pull request's number");
  return { kind: 'wait', target };
}

/**
 * Whether a binding served by `read` starts on `event` only from that read, so a delivery of
 * the event must not start it.
 */
export function readDecides(
  read: BindingRead,
  event: Pick<ForgeEvent, 'kind'> & { action?: string }
): boolean {
  switch (read.kind) {
    case 'label':
      return event.kind === 'label.changed' && event.action === 'added';
    case 'opened-issues':
      return event.kind === 'issue.lifecycle' && event.action === 'opened';
    case 'wait':
      return true;
    case 'none':
      return false;
  }
}

/** Whether a signed delivery starts `binding` by itself: one of an event no read decides. */
function isDelivered(
  config: GitHubSourceConfig,
  { selector: { kind, actions } }: GitHubSourceBinding,
  read: BindingRead
): boolean {
  if (config.webhookSecretEnv === undefined || isObservedOnlyEvent(kind)) return false;
  return (actions as readonly string[]).some(action => !readDecides(read, { kind, action }));
}

/** The reads that serve a binding, as the engine makes them: one per label name. */
function describedReads(
  { selector }: GitHubSourceBinding,
  read: BindingRead
): DescribedBinding['reads'] {
  switch (read.kind) {
    case 'label': {
      const labellers = admittedLabellers(selector);
      return read.names.map(label => ({
        kind: 'label',
        repo: read.repo,
        label,
        ...(labellers && { labellers }),
      }));
    }
    case 'opened-issues':
      return [{ kind: 'opened-issues', repo: read.repo }];
    case 'wait':
      return [{ kind: 'wait' }];
    case 'none':
      return [];
  }
}

/** What `binding` starts and how its events arrive, for the engine and every report. */
function describeBinding(
  config: GitHubSourceConfig,
  binding: GitHubSourceBinding
): DescribedBinding {
  const { bindingId, selector, launch, wake } = binding;
  const read = readServing(config, binding);
  const delivered = isDelivered(config, binding, read);
  return {
    bindingId,
    event: selector.kind,
    ...(selector.repository && {
      repo: { host: selector.repository.host, path: selector.repository.path },
    }),
    workflow: launch.workflowName,
    cwd: launch.cwd,
    reads: describedReads(binding, read),
    delivered,
    ...(read.kind === 'none' && {
      unserved: delivered
        ? `${read.reason}; it starts from its signed delivery to archon serve`
        : read.reason,
    }),
    ...(wake && {
      wake: {
        workflow: wake.workflow,
        wait: wake.wait,
        // No webhook carries settled checks, so their waits are still read past the deadline.
        ...(isObservedOnlyEvent(selector.kind) && { readPastDeadline: true as const }),
      },
    }),
  };
}

/**
 * The bindings of a source that run, and what each configured one is: its description, or why
 * it is refused.
 */
export function loadBindings(
  source: Omit<GitHubSourceConfig, 'bindings'>,
  configured: readonly ConfiguredBinding[]
): { config: GitHubSourceConfig; descriptions: SourceBindingDescription[] } {
  const checked = configured.map(entry => ({
    bindingId: entry.binding.bindingId,
    result: githubSourceBinding(entry),
  }));
  const config = {
    ...source,
    bindings: checked.flatMap(({ result }) => ('binding' in result ? [result.binding] : [])),
  };
  return {
    config,
    descriptions: checked.map(({ bindingId, result }) =>
      'binding' in result
        ? describeBinding(config, result.binding)
        : { bindingId, refused: result.refused }
    ),
  };
}

/** Whether the source's deliveries ring for the reads of its bindings, or why they cannot. */
export function sourceBells(
  sourceInstanceId: string,
  { webhookSecretEnv }: Pick<GitHubSourceConfig, 'webhookSecretEnv'>,
  descriptions: readonly SourceBindingDescription[]
): Pick<WebhookSourcePlugin, 'bells' | 'noBells'> {
  if (webhookSecretEnv === undefined)
    return {
      noBells: `its source names no webhook secret. Put one in ~/.archon/.env, name its variable as webhookSecretEnv in the source's config, and run: archon event source set ${shellWord(sourceInstanceId)} --config <file>`,
    };
  return descriptions.some(entry => 'reads' in entry && entry.reads.length > 0)
    ? { bells: { remoteAliases: Object.fromEntries(githubRemoteAliases) } }
    : {};
}
