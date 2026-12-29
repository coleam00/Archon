/**
 * The pack's pull-request reads and writes, and the marked comment on an issue or
 * pull request, through the forge contract (`forge` of `archon:script`).
 *
 * Every write is performed and then read back by the forge plugin, which reports
 * which of the contract's four outcomes happened. Nothing here repeats a write.
 * Authored content, such as a pull-request body or a comment, travels in a request
 * file, so it never reaches any process's argv.
 */

import { readFileSync } from 'node:fs';
import { artifactsDir, forge, type ForgeOperations } from 'archon:script';
import { type PrRecord, type QualifiedPr } from './identity.ts';
import { record } from './inputs.ts';

/**
 * The pull request a web URL names, as the forge plugin resolves it, or undefined when
 * the URL names none. A URL's shape belongs to the forge, so nothing in the pack parses
 * one. A forge that cannot answer throws: that is not an answer about the URL.
 */
export function resolvePrUrl(url: string): QualifiedPr | undefined {
  const value = forge('resolve', { remote: url, web: true });
  if (value.kind !== 'resolved' || value.subject?.kind !== 'pr') return undefined;
  return { repo: value.repo, number: value.subject.number };
}

/** The pull request a web URL names; a URL that names none refuses. */
export function prFromUrl(url: string): QualifiedPr {
  const pr = resolvePrUrl(url);
  if (pr === undefined) throw new Error(`"${url}" is not a pull request URL`);
  return pr;
}

export const PR_CREATE_UNRESOLVED = 'pr_create_unresolved';
/** The reason a tail's report gives when a node failure ended the run. */
export const RUN_FAILED = 'failed';

export const PR_CREATE_RECORD = 'pr-create-started';

export type PrPublicationRecord =
  | { readonly repo: QualifiedPr['repo']; readonly headRepo: QualifiedPr['repo']; readonly head: string }
  | { readonly pr: PrRecord };

export function encodePrPublicationRecord(value: PrPublicationRecord): string {
  return JSON.stringify(value);
}

export function decodePrPublicationRecord(value: unknown):
  | { readonly state: 'started' }
  | { readonly state: 'verified'; readonly pr: PrRecord } {
  const row = record(value);
  if (row && 'pr' in row) {
    // The file is this pack's own, written from a record the host validated; a partial one is not a verified pull request.
    const pr = record(row.pr);
    if (!record(pr?.repo) || typeof pr?.number !== 'number' || typeof pr.url !== 'string' || typeof pr.head !== 'string') {
      throw new Error('invalid pull-request record in the PR publication record');
    }
    return { state: 'verified', pr: pr as unknown as PrRecord };
  }
  if (!record(row?.repo) || !record(row?.headRepo) || typeof row?.head !== 'string' || row.head === '') {
    throw new Error('invalid PR publication record');
  }
  return { state: 'started' };
}

export interface PrView {
  readonly pr: PrRecord;
  readonly title: string;
  readonly body: string;
}

export interface CreatePrIntent {
  readonly repo: QualifiedPr['repo'];
  readonly headRepo: QualifiedPr['repo'];
  readonly head: string;
  readonly headRevision: string;
  readonly base: string;
  readonly title: string;
  readonly bodyPath: string;
  readonly draft: boolean;
}

function forgePrView(value: NonNullable<ForgeOperations['pr.view']['result']>): PrView {
  return { pr: value.pr, title: value.title ?? '', body: value.body ?? '' };
}

/**
 * The open pull request whose head is `headRepo:head` in `repo`, or undefined. The
 * forge's head selector answers only for an open pull request, and refuses more than one.
 */
export function findOpenPrByHead(
  repo: QualifiedPr['repo'],
  headRepo: QualifiedPr['repo'],
  head: string
): PrView | undefined {
  const value = forge('pr.view', { selector: { kind: 'head', repo, headRepo, head } });
  return value === null ? undefined : forgePrView(value);
}

export function viewPr(ref: QualifiedPr): PrView {
  const value = forge('pr.view', { selector: { kind: 'number', ref: { repo: ref.repo, number: ref.number } } });
  if (value === null) throw new Error('forge pr.view returned no result');
  return forgePrView(value);
}

/** Open the pull request and return the record the forge read back. */
export function createPr(intent: CreatePrIntent): PrRecord {
  return forge('pr.create', {
    repo: intent.repo,
    headRepo: intent.headRepo,
    head: intent.head,
    headRevision: intent.headRevision,
    base: intent.base,
    title: intent.title,
    body: readFileSync(intent.bodyPath, 'utf8'),
    draft: intent.draft,
  }).pr;
}

/**
 * The markers around the description section a delivery round publishes.
 * `deliver/commands/update-pr-body.md` names them literally; a test holds it to these.
 */
export const DESCRIPTION_SECTION = {
  start: '<!-- archon-delivery-description -->',
  end: '<!-- /archon-delivery-description -->',
} as const;

/**
 * Replace a pull request's whole description, written for `headRevision`, and return the
 * record read back from the forge. The forge refuses it when the pull request is at another
 * head, but it does not see a text edit: one saved between the caller's read and this write
 * is lost.
 */
export function editPrBody(ref: QualifiedPr, headRevision: string, body: string): PrRecord {
  return forge('pr.edit', { ref: { repo: ref.repo, number: ref.number }, headRevision, body }).pr;
}

/**
 * Put an open pull request into draft (`draft: true`) or take it out of draft, and
 * return the record read back from the forge. A pull request already in the wanted
 * state is not written.
 */
export function setPrDraft(ref: QualifiedPr, draft: boolean): PrRecord {
  return forge(draft ? 'pr.draft' : 'pr.ready', { ref: { repo: ref.repo, number: ref.number } }).pr;
}

/** An issue or a pull request, as a comment addresses it. */
export interface CommentSubject {
  readonly kind: 'issue' | 'pr';
  readonly ref: QualifiedPr;
}

/**
 * Write the one comment carrying `marker` on its first line, creating it if it is
 * not there yet and replacing it in place when it is. More than one marked comment
 * is a conflict the forge refuses: guessing which one is canonical would silently
 * abandon the other.
 *
 * A comment is public, so one that names the run's artifacts directory or the
 * node's checkout is refused rather than posted or edited: either path is a host
 * path no reader can open, and it publishes the host's user name and layout. The
 * check is on those two exact values, not on a path pattern, so a repository
 * path or a path a document quotes still publishes. Separators are compared as
 * `/`, because a Windows path reaches text written either way.
 */
export function upsertComment(subject: CommentSubject, marker: string, body: string): { readonly url: string } {
  const slashed = (text: string): string => text.replaceAll('\\', '/');
  for (const [name, path] of [
    ["the run's artifacts directory", artifactsDir()],
    ['the checkout', process.cwd()],
  ] as const) {
    if (slashed(body).includes(slashed(path))) {
      throw new Error(`the comment names a local path (${name}: ${path}); refusing to publish it`);
    }
  }
  const ref = { repo: subject.ref.repo, number: subject.ref.number };
  // A pull request keeps the original operation, so a plugin that predates
  // subjects still publishes reviews; an issue needs the subject form.
  const value =
    subject.kind === 'pr'
      ? forge('comment.upsert', { ref, marker, body })
      : forge('workitem.comment.upsert', { subject: { kind: 'issue', ref }, marker, body });
  return { url: value.comment.url };
}
