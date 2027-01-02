/**
 * A wait: something outside Archon a completed run says its item now waits for, opened on
 * the run's item when the run completes (`returns: { node, waits: <property> }`). The run
 * holds no session or slot while its item waits, and keeps its worktree only for a wake its
 * pack declares that takes its checkout. A source plugin's event binding with `wake` names
 * the waiting workflow, the wait and the value its event carries; when that event is
 * accepted, the engine closes the set as met and starts the binding's stage on the item in
 * the same transaction. Nothing starts at the deadline: an open set past it is listed in
 * the attention queue as overdue, and attention waiters wake then (`nextOverdueAt`).
 *
 * This module owns the shape and the descriptions the model reads with it, as `item-ask.ts`
 * does for asks. The loader adds `ITEM_WAITS_JSON_SCHEMA` to the returns node's
 * `output_format`.
 */
import { z } from 'zod';
import { gitObjectIdSchema } from './checkout-observation';
import type { AuthoredDagNode } from './dag-node';
import { isExecNode } from './node-guards';

/** What the waits property is for, read by the model as the property's description. */
export const ITEM_WAITS_DESCRIPTION = [
  'What the item now waits for outside Archon, such as checks finishing or a review arriving on a change.',
  'What happens after: this run ends, and nothing of it keeps running. Each wait opens on the item the run is for.',
  'When an event a binding maps to one of them arrives with exactly the `about` value you named, the set is met and the next stage starts on the item.',
  'An event about any other value (an older commit, say) starts nothing.',
  'A wait about a branch, `{ branch: <name> }`, is met instead the first time that branch has settled green: at its head, or, when you name the commit it was red at as `since_commit`, at the newest commit since that one whose checks have finished.',
  'Name the issue or pull request the event will be about as `subject` when the event names one: a review names its pull request, while checks name only a commit.',
  'The waits are alternatives: the first one met closes them all.',
  'When the set is still open past the time of any of them, the item is listed for an operator as overdue, naming what it waits for.',
  'A later completed run of this workflow on the same item replaces the waits still open.',
  'Leave the list empty when the item waits for nothing.',
].join(' ');

const WAIT_EVENT_PATTERN = /^[a-z0-9][a-z0-9-]*$/;

/**
 * What a wait is about: the exact value its event will carry (a commit id, as a string), or
 * a branch, met the first time the branch has settled green, whatever commit that is; the
 * wait's `since_commit` says which commits count. A wake resolves to the same type, so a wait
 * and an event are compared as one value (`sameWaitAbout`); the store keeps it as the `about`
 * and `about_kind` columns (`waitAboutColumns`, `waitAboutOf`).
 */
export const itemWaitAboutSchema = z
  .union([
    z.string().min(1),
    z.strictObject({
      branch: z
        .string()
        .min(1)
        .describe("The branch's short name, such as 'dev', not 'refs/heads/dev'."),
    }),
  ])
  .describe(
    "The exact value the event will carry, e.g. the full commit id of the change's head; only an event with this value meets the wait. Or an object whose `branch` names a branch, to wait until that branch has settled green; since_commit says which commits count."
  );
export type ItemWaitAbout = z.infer<typeof itemWaitAboutSchema>;

/** How the store names the form of `about`. A plain string is the `commit` form. */
type WaitAboutKind = 'commit' | 'branch';

/** `about` as the store's `about` and `about_kind` columns. */
export function waitAboutColumns(about: ItemWaitAbout): {
  about: string;
  aboutKind: WaitAboutKind;
} {
  return typeof about === 'string'
    ? { about, aboutKind: 'commit' }
    : { about: about.branch, aboutKind: 'branch' };
}

/**
 * The `about` the store's columns hold. Any kind but `branch` reads as the plain form, so a
 * row written before the column existed, which takes its default, reads as it always did.
 */
export function waitAboutOf(kind: string, value: string): ItemWaitAbout {
  return kind === 'branch' ? { branch: value } : value;
}

/** Whether two `about` values are the same, form included: branch `dev` is not text `dev`. */
export function sameWaitAbout(a: ItemWaitAbout, b: ItemWaitAbout): boolean {
  const left = waitAboutColumns(a);
  const right = waitAboutColumns(b);
  return left.about === right.about && left.aboutKind === right.aboutKind;
}

/** `about` in words: the value itself, or `branch <name>`. */
export function waitAboutText(about: ItemWaitAbout): string {
  return typeof about === 'string' ? about : `branch ${about.branch}`;
}

/**
 * The issue or pull request a wait is about on the forge, in the vocabulary a binding's
 * `subject.kind` predicate uses. A binding that maps no item finds the wait by it.
 */
export const itemWaitSubjectSchema = z
  .object({
    kind: z.enum(['pr', 'issue']).describe("'pr' for a pull request, 'issue' for an issue."),
    number: z
      .number()
      .int()
      .positive()
      .describe('The number of the pull request or issue on the forge.'),
  })
  .strict();
export type ItemWaitSubject = z.infer<typeof itemWaitSubjectSchema>;

// A model is given every property as required, so a provider in OpenAI strict mode (Codex),
// which refuses an optional property, takes the shape as it is; see `itemWaitsJsonSchema`.
const waitFields = {
  event: z
    .string()
    .regex(WAIT_EVENT_PATTERN, 'must be lowercase letters, digits and hyphens')
    .describe(
      "The name of the event the item waits for, as the project's bindings name it (e.g. 'checks' or 'review'): lowercase letters, digits and hyphens."
    ),
  about: itemWaitAboutSchema,
  // Read as null when omitted, so a script's output written before `subject` existed, or
  // a stored returns-node output a resumed run completes with, still opens its waits.
  subject: itemWaitSubjectSchema
    .nullable()
    .default(null)
    .describe(
      "The issue or pull request the event will be about, e.g. { kind: 'pr', number: 34 } for a review on pull request 34, also when this item is an issue. Only an event about this subject meets the wait. null when the event names no issue or pull request, as checks on a commit or a branch do; a wait about a branch names none."
    ),
  // Beside `about`, not in it: `about` is what an event is compared with, and an event names
  // only the branch. Read as null when omitted, as `subject` is.
  since_commit: gitObjectIdSchema
    .nullable()
    .default(null)
    .describe(
      'For a wait about a branch: the full commit id the branch was red at. The wait is then met when the newest commit since that one whose checks have finished is green, also while a newer one still runs. null when only a green head may meet it, and for a wait about anything but a branch.'
    ),
  within_minutes: z
    .number()
    .int()
    .positive()
    .describe(
      'How many minutes after this run completes the event is expected. Past that the item is listed for an operator; the wait stays open.'
    ),
};

/**
 * Why a set of waits disagrees, by path: each event is named once in a set, only a wait about
 * a branch counts from a commit, and such a wait names no subject. A branch's event names
 * none, and an event that names none meets only a wait that names none, so a branch wait with
 * a subject could never be met.
 */
function refineWaits(
  waits: readonly Pick<ItemWait, 'event' | 'about' | 'subject' | 'since_commit'>[],
  ctx: z.RefinementCtx
): void {
  const seen = new Set<string>();
  for (const [index, wait] of waits.entries()) {
    if (typeof wait.about !== 'string' && wait.subject !== null)
      ctx.addIssue({
        code: 'custom',
        path: [index, 'subject'],
        message: 'must be null for a wait about a branch: a branch names no issue or pull request',
      });
    if (typeof wait.about === 'string' && wait.since_commit !== null)
      ctx.addIssue({
        code: 'custom',
        path: [index, 'since_commit'],
        message: 'must be null for a wait that is not about a branch',
      });
    if (seen.has(wait.event))
      ctx.addIssue({
        code: 'custom',
        path: [index, 'event'],
        message: `'${wait.event}' is named more than once`,
      });
    seen.add(wait.event);
  }
}

/** A wait as a run leaves it: the shape the model writes and the store opens. */
export const itemWaitSchema = z.strictObject(waitFields);
export type ItemWait = z.infer<typeof itemWaitSchema>;

/** The waits property's value. */
export const itemWaitsSchema = z
  .array(itemWaitSchema)
  .superRefine(refineWaits)
  .describe(ITEM_WAITS_DESCRIPTION);

function waitsJsonSchema(io: 'input' | 'output'): Readonly<Record<string, unknown>> {
  const { $schema: _dialect, ...schema } = z.toJSONSchema(itemWaitsSchema, { io });
  return schema;
}

/**
 * The JSON Schema of the waits property, with its descriptions, added to the returns node's
 * `output_format`. Built once per form; readers take a copy (`itemWaitsJsonSchema`).
 */
const ITEM_WAITS_JSON_SCHEMAS = {
  input: waitsJsonSchema('input'),
  output: waitsJsonSchema('output'),
};

/**
 * A fresh copy of the waits property's JSON Schema for `node`, so no two nodes share one
 * object. A model answers every node but a bash or script one, and gets every property
 * required, because a provider in OpenAI strict mode refuses an optional one. A bash or
 * script node is checked against what the parser reads, where `subject` and
 * `since_commit` may be omitted.
 */
export function itemWaitsJsonSchema(node: AuthoredDagNode): Record<string, unknown> {
  return structuredClone(ITEM_WAITS_JSON_SCHEMAS[isExecNode(node) ? 'input' : 'output']) as Record<
    string,
    unknown
  >;
}

/** `value` as a list of waits, or why it is not one, naming the first problem's path. */
export function parseItemWaits(
  value: unknown
): { readonly waits: ItemWait[] } | { readonly problem: string } {
  const parsed = itemWaitsSchema.safeParse(value);
  if (parsed.success) return { waits: parsed.data };
  const issue = parsed.error.issues[0];
  if (issue === undefined) return { problem: 'is not a list of waits' };
  const path = issue.path
    .map(part => (typeof part === 'number' ? `[${String(part)}]` : `.${String(part)}`))
    .join('');
  return { problem: path === '' ? issue.message : `${path} ${issue.message}` };
}

/** A wait as the store holds it: what the run left, and how it closed once it did. */
export interface StoredItemWait {
  id: string;
  itemId: string;
  /** The run that left the wait; its waits are one set. */
  runId: string;
  workflowName: string;
  position: number;
  event: string;
  about: ItemWaitAbout;
  subject: ItemWaitSubject | null;
  /** The commit a wait about a branch counts from: green there or at a newer one meets it. */
  sinceCommit: string | null;
  openedAt: string;
  /** `openedAt` plus the wait's `within_minutes`: past it, an open wait is overdue. */
  deadlineAt: string;
  /**
   * Why the wait cannot end at the moment, as the event sources last read it; null when it can,
   * when none has read it yet, and once it closed. An observation, not a status: the wait stays
   * open, and the next read that succeeds clears it.
   */
  cannotEndReason: string | null;
  closed:
    | null
    /** An accepted event met this set; the receipt and binding it started. */
    | { as: 'met'; at: string; receiptId: string; bindingId: string }
    | { as: 'replaced'; at: string; byRunId: string }
    | { as: 'withdrawn'; at: string };
}

/** A set's deadline: its earliest wait's. At it the set is overdue and raises attention. */
export function waitSetDeadline(set: readonly [StoredItemWait, ...StoredItemWait[]]): string {
  return set.reduce(
    (earliest, wait) =>
      Date.parse(wait.deadlineAt) < Date.parse(earliest) ? wait.deadlineAt : earliest,
    set[0].deadlineAt
  );
}

/**
 * The next moment, in epoch milliseconds, after `now` at which a set among `waits` goes
 * overdue, or undefined when none will. It skips the item-end filter `overdueWaitItems`
 * applies, so a set on an ended item may still name a moment; waking then costs a reader one
 * read that finds nothing new and changes no result.
 */
export function nextOverdueAt(waits: readonly StoredItemWait[], now: Date): number | undefined {
  let next: number | undefined;
  for (const set of waitSets(waits)) {
    const at = Date.parse(waitSetDeadline(set));
    if (at > now.getTime() && (next === undefined || at < next)) next = at;
  }
  return next;
}

/** The open waits as sets, one per run that left them, in the store's order. */
export function waitSets(
  waits: readonly StoredItemWait[]
): [StoredItemWait, ...StoredItemWait[]][] {
  const sets = new Map<string, [StoredItemWait, ...StoredItemWait[]]>();
  for (const wait of waits) {
    const set = sets.get(wait.runId);
    if (set === undefined) sets.set(wait.runId, [wait]);
    else set.push(wait);
  }
  return [...sets.values()];
}

/**
 * What a binding that a set of waits woke passes its stage, under the binding's `wake.input`:
 * the wait the event met, the run that left it, and when it opened and fell due.
 */
export interface MetWaitInput {
  event: string;
  about: ItemWaitAbout;
  subject: ItemWaitSubject | null;
  workflow: string;
  runId: string;
  waitingSince: string;
  deadline: string;
}

/** What became of withdrawing a set of waits. */
export type ItemWaitsWithdrawResult =
  /** The run left no waits. */
  | { kind: 'not_found' }
  /** This write closed the set's open waits; `waits` is the set after it. */
  | { kind: 'withdrawn'; waits: readonly [StoredItemWait, ...StoredItemWait[]] }
  /** No wait of the set was open: it was met, replaced or already withdrawn. */
  | {
      kind: 'refused';
      closedAs: NonNullable<StoredItemWait['closed']>['as'];
      waits: readonly [StoredItemWait, ...StoredItemWait[]];
    };
