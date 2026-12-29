/**
 * Which of a source's reads a delivery's changes name: the open waits, and the declared label
 * and opened-issue reads. How a wait is matched with a commit, branch or pull request is here
 * once, for this choice and for the observer's guard on what the forge may be asked.
 */
import { type ItemWaitAbout, waitAboutColumns } from '@archon/workflows/schemas/item-wait';
import type {
  ObservedItemWait,
  ObservedLabelRead,
  ObservedOpenedIssueRead,
  SourceChange,
} from '@archon/workflows/webhook-source-plugin';
import type { ObservedRepos } from './observed-repos';

type WaitTest = (wait: ObservedItemWait) => boolean;

/** Whether a wait is about exactly this commit value or branch. */
export const aboutIs =
  (about: ItemWaitAbout): WaitTest =>
  wait =>
    JSON.stringify(waitAboutColumns(wait.about)) === JSON.stringify(waitAboutColumns(about));

/**
 * Whether a wait is about this branch and, when a commit is given, counts from that commit. A
 * read that names no commit is of the head, which every wait about the branch names.
 */
export const onBranch =
  (branch: string, sinceCommit?: string): WaitTest =>
  wait =>
    aboutIs({ branch })(wait) && (sinceCommit === undefined || wait.sinceCommit === sinceCommit);

/**
 * Whether a wait is on this pull request: it names it as its subject, or, naming none, the
 * number ends the key of its item. How the number is read from the key is the binding's own
 * mapping, which only the plugin knows; any prefix-and-number mapping leaves it at the end.
 */
export const onPullRequest =
  (number: number): WaitTest =>
  wait =>
    wait.subject === null
      ? wait.itemKey.endsWith(String(number))
      : wait.subject.kind === 'pr' && wait.subject.number === number;

/** The waits a change is about, wherever they are, or undefined when it names no wait. */
function waitTest(change: SourceChange): WaitTest | undefined {
  switch (change.kind) {
    case 'commit':
      return aboutIs(change.revision);
    case 'branch':
      return onBranch(change.branch);
    case 'pr':
      return onPullRequest(change.number);
    case 'label':
    case 'opened-issues':
      return undefined;
  }
}

/** The reads one observation makes: the waits, and the declared label and opened-issue reads. */
export interface SourceReads {
  waits: readonly ObservedItemWait[];
  labels: readonly ObservedLabelRead[];
  openedIssues: readonly ObservedOpenedIssueRead[];
}

// Compared without regard to case: a match too wide costs one read, one too narrow loses the
// event until the poll.
const folded = (...parts: string[]): string => JSON.stringify(parts).toLowerCase();

/** The reads of `from` that `change` names. `aliases` are the forge's remote aliases. */
export async function readsNamedBy(
  change: SourceChange,
  from: SourceReads,
  repos: ObservedRepos,
  aliases: Readonly<Record<string, string>>
): Promise<SourceReads> {
  const { host, path } = change.repo;
  const test = waitTest(change);
  const waits: ObservedItemWait[] = [];
  for (const wait of test === undefined ? [] : from.waits.filter(test))
    if (await repos.owns(wait, change.repo, aliases)) waits.push(wait);
  return {
    waits,
    labels:
      change.kind === 'label'
        ? from.labels.filter(
            ({ repo, label }) =>
              folded(repo.host, repo.path, label) === folded(host, path, change.label)
          )
        : [],
    openedIssues:
      change.kind === 'opened-issues'
        ? from.openedIssues.filter(
            ({ repo }) => folded(repo.host, repo.path) === folded(host, path)
          )
        : [],
  };
}
