/**
 * Which observe read, if any, serves a GitHub binding, and so whether the read or the signed
 * delivery starts it. The one owner of that answer: what `observe` reads, what `receive`
 * leaves to it, and which bindings are reported as not observed all come from here.
 */
import type { z } from '@hono/zod-openapi';
import {
  admittedLabellers,
  type ForgeEvent,
  isObservedOnlyEvent,
  predicateValues,
} from '@archon/forge';
import type {
  ObservedLabels,
  ObservedOpenedIssues,
  UnservedBinding,
} from '@archon/workflows/webhook-source-plugin';
import type { githubSourceBindingSchema, githubWebhookSourceConfigSchema } from './source-config';

export type GitHubSourceBinding = z.infer<typeof githubSourceBindingSchema>;
export type GitHubSourceConfig = z.infer<typeof githubWebhookSourceConfigSchema>;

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
export function readDecides(read: BindingRead, event: ForgeEvent): boolean {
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

/**
 * Why no read serves `binding`, and how it starts instead, or undefined for a wake nothing
 * delivers: the wait observation reports that for each wait.
 */
function unservedReason(
  config: GitHubSourceConfig,
  { selector, wake }: GitHubSourceBinding,
  reason: string
): string | undefined {
  if (config.webhookSecretEnv !== undefined && !isObservedOnlyEvent(selector.kind))
    return `${reason}; it starts from its signed delivery`;
  return wake === undefined || selector.kind === 'label.changed' ? reason : undefined;
}

/**
 * What the bindings of a source declare to the engine: the label reads (one per label name,
 * with the labellers the binding admits) and opened-issue reads they name, the bindings no
 * read serves, and whether its deliveries ring for the reads that do.
 */
export function declaredReads(config: GitHubSourceConfig): {
  labels: Required<ObservedLabels>;
  opened: Required<ObservedOpenedIssues>;
  other: UnservedBinding[];
  rings: boolean;
} {
  const labels: Required<ObservedLabels> = { reads: [], unserved: [] };
  const opened: Required<ObservedOpenedIssues> = { reads: [], unserved: [] };
  const other: UnservedBinding[] = [];
  const unserved = { 'label.changed': labels.unserved, 'issue.lifecycle': opened.unserved };
  const reads = config.bindings.map(binding => ({ binding, read: readServing(config, binding) }));
  for (const { binding, read } of reads) {
    const { selector, bindingId } = binding;
    if (read.kind === 'opened-issues') opened.reads.push({ bindingId, repo: read.repo });
    if (read.kind === 'label') {
      const labellers = admittedLabellers(selector);
      for (const label of read.names)
        labels.reads.push({ bindingId, repo: read.repo, label, ...(labellers && { labellers }) });
    }
    const reason = read.kind === 'none' && unservedReason(config, binding, read.reason);
    if (reason)
      (unserved[selector.kind as keyof typeof unserved] ?? other).push({ bindingId, reason });
  }
  const rings = config.webhookSecretEnv !== undefined && reads.some(r => r.read.kind !== 'none');
  return { labels, opened, other, rings };
}
