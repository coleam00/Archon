import { z } from 'zod';
import { recordSurfaceSchema } from './schemas/record-surface';
import type { WorkflowRunStatus } from './schemas/run-status';

export const STATE_DOCUMENT_LIMIT = 64 * 1024;
const NAME_LIMIT = 200;
/** What a name's parts are made of, as the inside of a regex character class. */
const NAME_CHARACTERS = 'a-z0-9._-';
/** What a name may contain, in the words every refusal of one uses. */
const NAME_RULE = `expected 1 to ${String(NAME_LIMIT)} characters of [${NAME_CHARACTERS}], in parts separated by single slashes`;
export const stateDocumentNameSchema = z
  .string()
  .min(1, NAME_RULE)
  .max(NAME_LIMIT, NAME_RULE)
  .regex(new RegExp(`^[${NAME_CHARACTERS}]+(?:/[${NAME_CHARACTERS}]+)*$`), NAME_RULE);
export type StateValue = z.infer<ReturnType<typeof z.json>>;
function isStateValue(value: unknown, ancestors = new Set<object>()): value is StateValue {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return true;
  if (typeof value === 'number') return Number.isFinite(value);
  if (typeof value !== 'object' || ancestors.has(value)) return false;
  if (
    !Array.isArray(value) &&
    Object.getPrototypeOf(value) !== Object.prototype &&
    Object.getPrototypeOf(value) !== null
  )
    return false;
  ancestors.add(value);
  const valid = (Array.isArray(value) ? [...value] : Object.values(value)).every(member =>
    isStateValue(member, ancestors)
  );
  ancestors.delete(value);
  return valid;
}
// JSON validation must preserve all own members, including __proto__.
export const stateValueSchema = z.custom<StateValue>(
  value => isStateValue(value),
  'expected a JSON value whose numbers are finite'
);
/** Why no write stores null: a revision without a value is a deleted document. */
export const NULL_VALUE_REFUSAL =
  'a state document cannot hold null; `archon state delete` removes one';
const pointerSchema = z
  .string()
  .refine(
    path => path === '' || (path.startsWith('/') && !/~(?![01])/u.test(path)),
    'Expected an RFC 6901 JSON Pointer'
  );
export const statePatchOpSchema = z.discriminatedUnion('op', [
  z.object({ op: z.literal('set'), path: pointerSchema, value: stateValueSchema }).strict(),
  z.object({ op: z.literal('remove'), path: pointerSchema }).strict(),
  z.object({ op: z.literal('append'), path: pointerSchema, value: stateValueSchema }).strict(),
]);
export type StatePatchOp = z.infer<typeof statePatchOpSchema>;
const statePatchOpsSchema = z.array(statePatchOpSchema).min(1);
// A write inside a run names its run and node; any other write names only the surface
// it came through. Neither records who acted or whether a person or an agent did.
export const stateWriterSchema = z.discriminatedUnion('kind', [
  z
    .object({ kind: z.literal('run'), runId: z.string().min(1), nodePath: z.string().min(1) })
    .strict(),
  z.object({ kind: z.literal('surface'), via: recordSurfaceSchema }).strict(),
]);
export type StateWriter = z.infer<typeof stateWriterSchema>;
export const stateRevisionNumberSchema = z
  .number()
  .int()
  .nonnegative()
  .max(Number.MAX_SAFE_INTEGER - 1);
export const stateOperationSchema = z.discriminatedUnion('op', [
  z.object({ op: z.literal('put') }).strict(),
  z.object({ op: z.literal('delete') }).strict(),
  // A run took the lease and changed nothing else; the revision repeats the prior value.
  z.object({ op: z.literal('claim') }).strict(),
  // `ifRevision` is present when the patch was computed from that revision, absent when
  // it applied to whatever revision was latest.
  z
    .object({
      op: z.literal('patch'),
      ops: statePatchOpsSchema,
      ifRevision: stateRevisionNumberSchema.optional(),
    })
    .strict(),
]);
/** A run's claim on a document, as a revision records it. */
export const stateLeaseSchema = z
  .object({
    runId: z.string().min(1),
    nodePath: z.string().min(1),
    takenAt: z.iso.datetime({ offset: true }),
  })
  .strict();
export type StateLease = z.infer<typeof stateLeaseSchema>;
/** A lease as a read reports it: whether its holder still owns it is computed at read time. */
export const stateLeaseViewSchema = stateLeaseSchema.extend({ live: z.boolean() }).strict();
export type StateLeaseView = z.infer<typeof stateLeaseViewSchema>;
/**
 * Whether a run in this status still owns its leases. `completed` and `cancelled` are
 * final (abandon records `cancelled`), and only a finished run can be deleted, so a
 * missing run (`null`) has ended too. `failed` stays live because it can be resumed.
 * Ending is monotone: no status a run can leave revives ownership, so a lease ends
 * without any write when its holder's run ends.
 */
export function isStateLeaseHolderLive(status: WorkflowRunStatus | null): boolean {
  return status !== null && status !== 'completed' && status !== 'cancelled';
}
export function viewStateLease(
  lease: StateLease | null,
  holderStatus: WorkflowRunStatus | null
): StateLeaseView | null {
  return lease === null ? null : { ...lease, live: isStateLeaseHolderLive(holderStatus) };
}
export const stateRevisionSchema = z.object({
  name: stateDocumentNameSchema,
  revision: z.number().int().positive(),
  value: stateValueSchema,
  operation: stateOperationSchema,
  writer: stateWriterSchema,
  lease: stateLeaseViewSchema.nullable(),
  createdAt: z.iso.datetime({ offset: true }),
});
export type StateRevision = z.infer<typeof stateRevisionSchema>;
/**
 * Where a document lives. Every project key has at least two segments (`owner/repo`,
 * `_folder/<slug>`, `@cwd/<basename>-<digest>`), so the one-segment install key cannot collide with one.
 */
export const stateProjectKeySchema = z.string().regex(/^[^/]+(?:\/[^/]+)+$/u);
export const stateScopeSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('project'), key: stateProjectKeySchema }).strict(),
  z.object({ kind: z.literal('install') }).strict(),
]);
export type StateScope = z.infer<typeof stateScopeSchema>;
const INSTALL_SCOPE_KEY = '_install';
/** The storage key a store files a scope's documents under. */
export function stateScopeKey(scope: StateScope): string {
  const parsed = stateScopeSchema.parse(scope);
  return parsed.kind === 'install' ? INSTALL_SCOPE_KEY : parsed.key;
}
export const stateNamePrefixSchema = z
  .string()
  .regex(
    new RegExp(`^[/${NAME_CHARACTERS}]{0,${String(NAME_LIMIT)}}$`, 'u'),
    `expected at most ${String(NAME_LIMIT)} characters of [${NAME_CHARACTERS}] and slashes`
  );
export const stateDocumentSummarySchema = z.object({
  name: stateDocumentNameSchema,
  revision: z.number().int().positive(),
  updatedAt: z.iso.datetime({ offset: true }),
  writer: stateWriterSchema,
  lease: stateLeaseViewSchema.nullable(),
  deleted: z.boolean(),
});
export type StateDocumentSummary = z.infer<typeof stateDocumentSummarySchema>;
export const stateWriteScopeSchema = z.object({
  scope: stateScopeSchema,
  name: stateDocumentNameSchema,
  writer: stateWriterSchema,
  /** Present, the write is refused unless the writing run holds the document's live lease. */
  held: z.literal(true).optional(),
});
/**
 * What a put or patch does to the document's lease. Absent, the write keeps whatever
 * lease the document had. Only a run can take or release one, and only for itself.
 */
export const stateLeaseChangeSchema = z.enum(['take', 'release']);
export type StateLeaseChange = z.infer<typeof stateLeaseChangeSchema>;
export const statePutSchema = stateWriteScopeSchema.extend({
  value: stateValueSchema.refine(value => value !== null, NULL_VALUE_REFUSAL),
  ifRevision: stateRevisionNumberSchema,
  lease: stateLeaseChangeSchema.optional(),
});
export const statePatchSchema = stateWriteScopeSchema.extend({
  ops: statePatchOpsSchema,
  ifRevision: stateRevisionNumberSchema.optional(),
  lease: stateLeaseChangeSchema.optional(),
});
export const stateDeleteSchema = stateWriteScopeSchema.extend({
  ifRevision: stateRevisionNumberSchema.optional(),
});

export const stateClaimSchema = stateWriteScopeSchema
  .omit({ held: true })
  .extend({ ifRevision: z.number().int().positive() });

export class StateRevisionConflictError extends Error {
  constructor(
    public readonly name: string,
    public readonly expected: number,
    public readonly actual: number
  ) {
    super(
      `State document '${name}' revision conflict: expected ${String(expected)}, actual ${String(actual)}`
    );
  }
}
/** Another run's live lease refuses this run's take or release; the write was not made. */
export class StateLeaseHeldError extends Error {
  constructor(
    public readonly name: string,
    public readonly holder: StateLease
  ) {
    super(`State document '${name}' is leased by live run ${holder.runId}`);
  }
}
/** A claim of a deleted document, named at the revision of its delete; nothing was written. */
export class StateDocumentMissingError extends Error {
  constructor(public readonly name: string) {
    super(`State document '${name}' is deleted`);
  }
}
/** A `held` write by a writer that does not hold the document's live lease; nothing was written. */
export class StateLeaseNotHeldError extends Error {
  constructor(
    public readonly name: string,
    /** The live lease another run holds, or null when the document has no live lease. */
    public readonly holder: StateLease | null
  ) {
    super(
      `State document '${name}' lease is not held by the writing run: ${holder ? `live run ${holder.runId} holds it` : 'it has no live lease'}`
    );
  }
}
/**
 * The lease the next revision records. A delete clears it, a write that names no change
 * keeps it, and a take or release by a run is refused while another run's lease is live.
 * A run that already holds a live lease keeps it as taken. A `held` write of any kind is
 * refused unless its run holds the live lease. Stores call this inside the transaction
 * that reads `prior` and writes the revision, so the check and the write are one step.
 */
export function nextStateLease(
  prior: StateRevision | null,
  write: {
    name: string;
    writer: StateWriter;
    lease?: StateLeaseChange | undefined;
    held?: true | undefined;
  },
  operation: StateRevision['operation'],
  takenAt: string
): StateLease | null {
  const current = prior?.lease ?? null;
  const kept: StateLease | null =
    current === null
      ? null
      : { runId: current.runId, nodePath: current.nodePath, takenAt: current.takenAt };
  const live = current?.live === true ? kept : null;
  if (write.held && (write.writer.kind !== 'run' || live?.runId !== write.writer.runId))
    throw new StateLeaseNotHeldError(write.name, live);
  if (operation.op === 'delete') return null;
  if (write.lease === undefined) return kept;
  if (write.writer.kind !== 'run') throw new Error('Only a run can take or release a state lease');
  if (live && live.runId !== write.writer.runId) throw new StateLeaseHeldError(write.name, live);
  if (write.lease === 'release') return null;
  return live ?? { runId: write.writer.runId, nodePath: write.writer.nodePath, takenAt };
}
export class StateDocumentTooLargeError extends Error {
  constructor(
    public readonly name: string,
    public readonly bytes: number,
    public readonly limit = STATE_DOCUMENT_LIMIT
  ) {
    super(`State document '${name}' is ${String(bytes)} bytes; limit is ${String(limit)}`);
  }
}
/**
 * The error a store throws when a revision did not parse; any other failure stays itself.
 * The message never quotes what is stored.
 */
export function stateRevisionReadError(name: string, revision: number, error: unknown): unknown {
  if (!(error instanceof z.ZodError || error instanceof SyntaxError)) return error;
  return new Error(
    `State document '${name}' cannot be read: its stored revision ${String(revision)} is not valid`,
    { cause: error }
  );
}
export class StatePatchError extends Error {
  constructor(
    public readonly name: string,
    public readonly opIndex: number,
    public readonly reason: string
  ) {
    super(`State document '${name}' patch operation ${String(opIndex)}: ${reason}`);
  }
}

export function parseStatePatchInput(
  input: z.infer<typeof statePatchSchema>
): z.infer<typeof statePatchSchema> {
  stateWriteScopeSchema.parse(input);
  const parsed = statePatchSchema.safeParse(input);
  if (parsed.success) return parsed.data;
  const issue = parsed.error.issues[0];
  throw new StatePatchError(
    input.name,
    typeof issue?.path[1] === 'number' ? issue.path[1] : 0,
    'Invalid patch fields'
  );
}

export function validateStateValue(value: StateValue, name = ''): void {
  stateValueSchema.parse(value);
  const bytes = new TextEncoder().encode(JSON.stringify(value)).length;
  if (bytes > STATE_DOCUMENT_LIMIT) throw new StateDocumentTooLargeError(name, bytes);
}

type Container = StateValue[] | Record<string, StateValue>;
function container(value: StateValue): Container {
  if (value === null || typeof value !== 'object')
    throw new Error('Pointer traverses a non-container');
  return value;
}
function arrayIndex(key: string, length: number, allowEnd: boolean): number {
  if (!/^(0|[1-9][0-9]*)$/u.test(key)) throw new Error('Invalid array index');
  const index = Number(key);
  if (!Number.isSafeInteger(index) || index > length || (!allowEnd && index === length))
    throw new Error('Array index out of bounds');
  return index;
}
function read(parent: Container, key: string): StateValue | undefined {
  return Array.isArray(parent)
    ? parent[arrayIndex(key, parent.length, true)]
    : Object.hasOwn(parent, key)
      ? parent[key]
      : undefined;
}
function set(parent: Container, key: string, value: StateValue): void {
  if (Array.isArray(parent)) parent[arrayIndex(key, parent.length, true)] = value;
  else
    Object.defineProperty(parent, key, {
      value,
      writable: true,
      enumerable: true,
      configurable: true,
    });
}

export function applyStatePatch(
  value: StateValue,
  ops: readonly StatePatchOp[],
  name = ''
): StateValue {
  let result = structuredClone(value);
  if (ops.length === 0) throw new StatePatchError(name, 0, 'Expected at least one operation');
  for (const [opIndex, supplied] of ops.entries()) {
    try {
      result = applyPatchOp(result, statePatchOpSchema.parse(supplied));
      if (result === null) throw new Error(NULL_VALUE_REFUSAL);
      validateStateValue(result, name);
    } catch (error) {
      if (error instanceof StateDocumentTooLargeError) throw error;
      throw new StatePatchError(
        name,
        opIndex,
        error instanceof Error ? error.message : String(error)
      );
    }
  }
  return result;
}

function pointerSegments(path: string): string[] {
  if (path === '') return [];
  return path
    .slice(1)
    .split('/')
    .map(segment => segment.replaceAll('~1', '/').replaceAll('~0', '~'));
}

/** Applies one op in place below the root; an op on the root returns the new document. */
function applyPatchOp(document: StateValue, op: StatePatchOp): StateValue {
  const segments = pointerSegments(op.path);
  const key = segments.pop();
  if (key === undefined) return applyRootOp(document, op);
  const parent = pointerParent(document, segments, op.op !== 'remove');
  switch (op.op) {
    case 'set':
      set(parent, key, structuredClone(op.value));
      break;
    case 'remove':
      removeMember(parent, key);
      break;
    case 'append':
      appendMember(parent, key, op.value);
      break;
  }
  return document;
}

function applyRootOp(document: StateValue, op: StatePatchOp): StateValue {
  switch (op.op) {
    case 'set':
      return structuredClone(op.value);
    case 'remove':
      throw new Error('Use delete to remove the document');
    case 'append':
      if (!Array.isArray(document)) throw new Error('Append target must be an array');
      document.push(structuredClone(op.value));
      return document;
  }
}

/** Walks to the container holding the pointer's last segment. A missing step is created
 * as an object, except for a remove, whose path must already exist. */
function pointerParent(document: StateValue, segments: string[], create: boolean): Container {
  let parent = container(document);
  for (const key of segments) {
    let child = read(parent, key);
    if (child === undefined && create) {
      child = {};
      set(parent, key, child);
    }
    if (child === undefined) throw new Error('Pointer does not exist');
    parent = container(child);
  }
  return parent;
}

function removeMember(parent: Container, key: string): void {
  if (read(parent, key) === undefined) throw new Error('Pointer does not exist');
  if (Array.isArray(parent)) parent.splice(arrayIndex(key, parent.length, false), 1);
  else Reflect.deleteProperty(parent, key);
}

function appendMember(parent: Container, key: string, value: StateValue): void {
  let target = read(parent, key);
  if (target === undefined) {
    target = [];
    set(parent, key, target);
  }
  if (!Array.isArray(target)) throw new Error('Append target must be an array');
  target.push(structuredClone(value));
}

/** The operation a patch records: its ops, plus the revision it named, if any. */
export function statePatchOperation(
  input: z.infer<typeof statePatchSchema>
): Extract<StateRevision['operation'], { op: 'patch' }> {
  return {
    op: 'patch',
    ops: input.ops,
    ...(input.ifRevision !== undefined ? { ifRevision: input.ifRevision } : {}),
  };
}

/** The value a claim's revision repeats: that of the live document at the named revision. */
export function stateClaimValue(
  prior: Pick<StateRevision, 'revision' | 'value'> | null | undefined,
  input: { name: string; ifRevision: number }
): StateValue {
  const actual = prior?.revision ?? 0;
  if (actual !== input.ifRevision)
    throw new StateRevisionConflictError(input.name, input.ifRevision, actual);
  if (prior?.value == null) throw new StateDocumentMissingError(input.name);
  return prior.value;
}
/**
 * Why the store refused a write or passed over a claim candidate. Every surface that
 * reports a refusal names it with one of these, so one condition has one name.
 */
export const stateRefusalReasonSchema = z.enum([
  'missing',
  'revision_moved',
  'lease_held',
  'lease_not_held',
]);
export type StateRefusalReason = z.infer<typeof stateRefusalReasonSchema>;
const refusal = stateRefusalReasonSchema.enum;
/** Why a store refused a write without making it; `missing` is only ever a claim skip. */
export const stateConflictSchema = stateRefusalReasonSchema.exclude(['missing']);
export type StateConflict = z.infer<typeof stateConflictSchema>;

/** The reason a store error stands for, or undefined when it is not a refusal. */
export function stateRefusalReason(error: unknown): StateRefusalReason | undefined {
  if (error instanceof StateDocumentMissingError) return refusal.missing;
  if (error instanceof StateRevisionConflictError) return refusal.revision_moved;
  if (error instanceof StateLeaseHeldError) return refusal.lease_held;
  if (error instanceof StateLeaseNotHeldError) return refusal.lease_not_held;
  return undefined;
}

/** Documents a run offers to claim, in its own order of preference. */
export const stateClaimCandidatesSchema = z
  .array(stateClaimSchema.pick({ name: true, ifRevision: true }).strict())
  .min(1);
export const stateClaimSkipSchema = z.discriminatedUnion('reason', [
  z.object({ name: stateDocumentNameSchema, reason: z.literal(refusal.missing) }).strict(),
  z
    .object({
      name: stateDocumentNameSchema,
      reason: z.literal(refusal.revision_moved),
      revision: z.number().int().nonnegative(),
    })
    .strict(),
  z
    .object({
      name: stateDocumentNameSchema,
      reason: z.literal(refusal.lease_held),
      holder: stateLeaseSchema,
    })
    .strict(),
]);
export const stateClaimResultSchema = z.object({
  claimed: stateRevisionSchema.nullable(),
  skipped: z.array(stateClaimSkipSchema),
});
export type StateClaimResult = z.infer<typeof stateClaimResultSchema>;
/**
 * Takes the lease of the first candidate whose revision still matches and whose lease is
 * free, ended or the run's own, and reports why each earlier candidate was passed over.
 * Each attempt is one store claim, so a candidate is taken atomically or not at all, and
 * one deleted meanwhile is passed over as missing.
 */
export async function claimFirstStateDocument(
  store: Pick<IStateDocumentStore, 'getStateDocument' | 'claimStateDocument'>,
  input: {
    scope: StateScope;
    writer: Extract<StateWriter, { kind: 'run' }>;
    candidates: z.infer<typeof stateClaimCandidatesSchema>;
  }
): Promise<StateClaimResult> {
  const { scope, writer } = input;
  const skipped: StateClaimResult['skipped'] = [];
  for (const { name, ifRevision } of stateClaimCandidatesSchema.parse(input.candidates)) {
    if ((await store.getStateDocument(scope, name)) === null) {
      skipped.push({ name, reason: refusal.missing });
      continue;
    }
    try {
      return {
        claimed: await store.claimStateDocument({ scope, name, writer, ifRevision }),
        skipped,
      };
    } catch (error) {
      // Deleted between the read above and the claim.
      if (error instanceof StateDocumentMissingError)
        skipped.push({ name, reason: refusal.missing });
      else if (error instanceof StateRevisionConflictError)
        skipped.push({ name, reason: refusal.revision_moved, revision: error.actual });
      else if (error instanceof StateLeaseHeldError)
        skipped.push({ name, reason: refusal.lease_held, holder: error.holder });
      else throw error;
    }
  }
  return { claimed: null, skipped };
}

export interface IStateDocumentStore {
  getStateDocument(scope: StateScope, name: string): Promise<StateRevision | null>;
  putStateDocument(input: z.infer<typeof statePutSchema>): Promise<StateRevision>;
  patchStateDocument(input: z.infer<typeof statePatchSchema>): Promise<StateRevision>;
  deleteStateDocument(input: z.infer<typeof stateDeleteSchema>): Promise<StateRevision>;
  /**
   * The writing run takes the lease of a live document at exactly `ifRevision`. The new
   * revision records `claim` and repeats the value; a live lease of another run refuses it.
   */
  claimStateDocument(input: z.infer<typeof stateClaimSchema>): Promise<StateRevision>;
  listStateRevisions(
    scope: StateScope,
    name: string,
    options?: { limit?: number }
  ): Promise<StateRevision[]>;
  /** Names with their latest revision, ordered by name; never values. */
  listStateDocuments(
    scope: StateScope,
    options?: { prefix?: string }
  ): Promise<StateDocumentSummary[]>;
  /** The latest revision of every live document, values included, ordered by name. */
  getStateDocuments(scope: StateScope, options?: { prefix?: string }): Promise<StateRevision[]>;
  pruneStateRevisions(olderThanDays: number): Promise<{ count: number }>;
  /** How many revisions `pruneStateRevisions(olderThanDays)` would remove now; reads only. */
  countPrunableStateRevisions(olderThanDays: number): Promise<{ count: number }>;
}
