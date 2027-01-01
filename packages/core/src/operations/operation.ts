/**
 * An operator operation: one input schema, one result schema and a declared set of typed
 * refusals, run by core and reached through every surface (CLI, HTTP, chat) as a translation.
 * Each operation also carries its CLI and HTTP address as data, so a surface serves every
 * operation on the table from that data and owns only its transport: the CLI exits 2 for
 * every refusal and prints its code, the server maps each refusal's kind to a status.
 *
 * The operator table is `./operator-operations`; this module holds the shape every entry has
 * and the parts every surface shares: input parsing, `input_invalid`, the outcome envelope.
 */
import type { RecordSurface } from '@archon/workflows/schemas/record-surface';
import { z } from 'zod';
import {
  modelMayCall,
  readsIntoModel,
  surfaceUnsupportedRefusal,
  type SurfaceUnsupportedRefusal,
} from './model-surfaces';
import {
  ADMIN_GRANT,
  adminMay,
  requireStartActor,
  type NotPermittedRefusal,
  type UserOf,
  type RunActor,
} from './run-authorization';

/**
 * Why an operation did not do what was asked. `message` is for whoever reads it; `code` and
 * the fields beside it are what a program branches on.
 */
export interface Refusal {
  code: string;
  message: string;
}

/** The input does not match the operation's schema; every operation can refuse it. */
export const inputInvalidRefusalSchema = z.object({
  code: z.literal('input_invalid'),
  message: z.string(),
});
export type InputInvalidRefusal = z.infer<typeof inputInvalidRefusalSchema>;

/**
 * What sort of refusal a code is, with no transport in it: nothing has what the input names
 * (`unknown`), the caller may not act (`forbidden`), the state refuses the request
 * (`conflict`), the request does not fit (`invalid`), or part of the work was done or could
 * not be done and the operator must act (`failed`), in which case the refusal says what was
 * already done. A surface maps each kind to its own signal; the HTTP API to a status.
 */
export type RefusalKind = 'unknown' | 'forbidden' | 'conflict' | 'invalid' | 'failed';

/**
 * What a refusal set says of one of its codes. `meaning` is plain text for every surface: what
 * is true when an operation answers with the code and, where that is not obvious, what to do next.
 */
export interface DeclaredRefusal {
  readonly kind: RefusalKind;
  readonly meaning: string;
}

/** Every set has it, so {@link refusalSet} adds it. */
const inputInvalidRefusals = {
  input_invalid: {
    kind: 'invalid',
    meaning: 'The input does not fit the operation. The message says what is missing or wrong.',
  },
} as const satisfies Record<InputInvalidRefusal['code'], DeclaredRefusal>;

/**
 * The refusals a family of operations can return: their schema, under one OpenAPI component
 * name, and the kind and meaning of each code.
 */
export interface RefusalSet<R extends Refusal> {
  /** The OpenAPI component id of the refusal schema. */
  name: string;
  schema: z.ZodType<R>;
  byCode: { readonly [C in R['code']]: DeclaredRefusal };
  /** A refusal of this set, checked against its code's variant. */
  refuse<C extends R['code']>(
    refusal: Extract<R, { code: C }>
  ): RefusedOutcome<Extract<R, { code: C }>>;
}

/**
 * Build a refusal set. Its schema must carry `input_invalid`, since every operation can
 * refuse its input, and `byCode` must declare every other code: a code without a meaning does
 * not compile.
 */
export function refusalSet<R extends Refusal>(definition: {
  name: string;
  schema: z.ZodType<R> &
    (InputInvalidRefusal extends R ? unknown : 'the schema must include inputInvalidRefusalSchema');
  byCode: {
    readonly [C in Exclude<NoInfer<R>['code'], InputInvalidRefusal['code']>]: DeclaredRefusal;
  };
}): RefusalSet<R> {
  // The parameter type requires every code of `R` but `input_invalid`, which is added here.
  const byCode = { ...definition.byCode, ...inputInvalidRefusals } as RefusalSet<R>['byCode'];
  return { ...definition, byCode, refuse: refusal => ({ ok: false, refusal }) };
}

export interface RefusedOutcome<R> {
  ok: false;
  refusal: R;
}

/** What an operation did: its result, or the refusal saying why not. */
export type OperationOutcome<Result, R> = { ok: true; result: Result } | RefusedOutcome<R>;

/**
 * How a CLI flag carries one input key: a string, a filesystem path, a boolean switch, a
 * repeatable string that fills an array, a whole number written as text, a repeatable
 * `key=value` that fills a string map (the key ends at the first `=`), or a document: the
 * path of a YAML or JSON file whose content is the key's value. A path is a string the CLI
 * resolves against its working directory (`--cwd`) when it is relative, as a shell user means
 * it; the operation, and every other surface, read it as given. A document's file is read
 * by the CLI, so the operation, like every other surface, receives its content.
 */
export type CliFlagKind =
  'string' | 'path' | 'boolean' | 'strings' | 'integer' | 'pairs' | 'document';

/**
 * One input flag as an operation declares it: the kind its value parses as and the help row
 * the CLI prints for it. A flag that takes a value names its placeholder, such as `<ref>`;
 * a switch has none. A flag whose key every variant of the input requires is marked
 * `required`, and only such a flag (`operationOver` checks the mark against the input type),
 * so usage and help show which flags a call must give without reading the schema.
 *
 * The flag is spelled as its key in kebab case unless `flag` names another spelling, for a
 * key whose flag reads better singular (`inputs` is `--input name=value`, repeatable). A
 * pairs flag may name `files`, a second repeatable flag of `key=path` whose file's content
 * fills the same map, so a long value is not typed on the command line.
 */
export type CliInputFlag<K extends CliFlagKind = CliFlagKind> = (K extends 'boolean'
  ? { kind: K; description: string }
  : { kind: K; value: string; description: string }) & {
  required?: true;
  flag?: string;
} & (K extends 'pairs' ? { files?: CliFilesFlag } : { files?: never });

/** A pairs flag's second flag, `--<flag> key=path`, whose file's content is the key's value. */
export interface CliFilesFlag {
  flag: string;
  value: string;
  description: string;
}

/** The flag kind that carries a value of type `V`; `never` when no flag can. */
export type CliFlagOf<V> = V extends boolean
  ? 'boolean'
  : V extends string
    ? 'string' | 'path'
    : V extends number
      ? 'integer'
      : V extends readonly string[]
        ? 'strings'
        : V extends Readonly<Record<string, string>>
          ? 'pairs'
          : V extends Readonly<Record<string, unknown>>
            ? // A map of values a pair's text is one kind of, such as JSON values.
              'pairs' | 'document'
            : never;

/** The inputs a CLI flag can carry, as a surface that serves every entry reads them. */
type FlaggedInput = Record<
  string,
  string | boolean | number | readonly string[] | Readonly<Record<string, unknown>>
>;

/**
 * The keys of an input, and the value one key holds, read through each variant of a union
 * input: `keyof` of a union is only the keys every variant shares.
 */
type InputKey<I> = I extends unknown ? keyof I & string : never;
type InputValue<I, K extends string> = I extends unknown
  ? K extends keyof I
    ? I[K]
    : never
  : never;

/** The keys of input `I` that take any text: those a word can give. */
type TextKey<I> = {
  [K in InputKey<I>]: string extends InputValue<I, K> ? K : never;
}[InputKey<I>];

/** Whether every variant of input `I` requires key `K`, so a call must give its flag. */
type Requires<I, K extends string> = [
  I extends unknown
    ? K extends keyof I
      ? Partial<Pick<I, K>> extends Pick<I, K>
        ? false
        : true
      : false
    : never,
] extends [true]
  ? true
  : false;

/**
 * How the CLI reaches an operation. The CLI derives the command's usage line and its help
 * entry from this address, so neither is written beside it.
 */
export interface CliAddress<Input = FlaggedInput> {
  /** The words after `archon` that name the command: a group, then one or two words under it. */
  command: readonly [string, string] | readonly [string, string, string];
  /**
   * The flags that carry the input, each keyed by the input key it fills, with the kind its
   * value's type allows and its help. The CLI spells a key's flag in kebab case
   * (`includeClosed` is `--include-closed`), and parses, accepts and prints help for them
   * from here; they, the mode flag, `--data-file`, `--as` when `takesAs` is set and the global
   * flags are all the operation takes.
   */
  input: {
    readonly [K in InputKey<Input>]?: CliInputFlag<CliFlagOf<NonNullable<InputValue<Input, K>>>>;
  };
  /**
   * The inputs the words after the command give, in order (`workflow artifacts <run-id> [path]`),
   * so they have no flag. Their entries in `input` still say their placeholder and help.
   */
  words?: readonly TextKey<Input>[];
  /**
   * When the command has another mode, the input flag that selects this operation. `--data-file`
   * does too, unless the command has a default operation, one without this field, whose it is.
   */
  selectedBy?: InputKey<Input>;
  /**
   * Switches the CLI reads around the call and never sends as input, each with its help:
   * how the command waits on what the operation did (`--no-follow`), not what it does.
   * The CLI host part of the operation (`OperationHost`) or its text reads them.
   */
  switches?: Readonly<Record<string, string>>;
  /**
   * Set when the operation records or answers the declared name (`RunActor.declared`), so its
   * command takes `--as`. Absent: the command refuses `--as` rather than take a name it would drop.
   */
  takesAs?: true;
  /**
   * When the command has another mode, a boolean flag that selects this operation and
   * carries no input (`isolation cleanup --merged`). Only that flag selects it, ahead of any
   * operation `selectedBy` or `--data-file` would select. It is never an input key.
   */
  modeFlag?: { flag: string; description: string };
  /**
   * What `--chat-project-id` does not apply to, and why, when an operation has more to say
   * than the default: "this command: an operation's scope is its input."
   */
  noProjectScope?: string;
}

/**
 * How the HTTP API reaches an operation. `path` and `names` are derived from the operation's
 * resource and action (`./operation-names`); a declaration states only the rest.
 */
export interface OperationHttp {
  method: 'get' | 'post';
  path: string;
  summary: string;
  /** The OpenAPI component names of the operation's input and result. */
  names: { input: string; result: string };
  /** The error a 500 answers with when `run` throws. */
  failure: string;
}

/**
 * Who may use an operation. Everyone who reaches the install may read; the operator's own
 * side (the CLI, a workflow node) may do everything; a signed-in user may act on a run they
 * started, or on anything as an admin; on a conversation they may reach; what has neither
 * needs an admin.
 *
 * - `anyone`: everyone who reaches the install. Nothing is checked.
 * - `runStarter`: the starter of the run it acts on, or an admin. Only the engine knows whose
 *   run it is, so its own check refuses (`assertMayAct`) and the entry lists `not_permitted`
 *   among the codes `run` returns; the table decides nothing a second time.
 * - `identified`: anyone the install identifies, for an operation that starts a run. Continuing
 *   a run (adopting or superseding it) needs that run's starter or an admin. As for
 *   `runStarter`, `run` refuses (an unidentified caller, or another user's run) and lists
 *   `not_permitted`.
 * - `conversationAccess`: whoever may reach the conversation it names, as a conversation route
 *   decides (`conversationVisibilityOf`). Only the input names the conversation, so `run`
 *   checks it and lists `not_permitted` among its codes, as a `runStarter` entry does.
 * - `admin`: the operator or an admin. `invokeOperation` checks it before the input is read,
 *   so `run` never sees a caller who may not and lists no `not_permitted` among its codes.
 */
export type OperationPermission =
  'anyone' | 'runStarter' | 'identified' | 'conversationAccess' | 'admin';

/** Each permission as people read it: the CLI help and the security page's table. */
export const PERMISSION_PHRASES: Readonly<Record<OperationPermission, string>> = {
  anyone: 'Anyone who reaches the install',
  runStarter: "The run's starter or an admin",
  identified: 'Anyone identified; continuing a run needs its starter or an admin',
  conversationAccess: 'Whoever may reach the conversation',
  admin: 'Admin only',
};

/** What the table reads to check an `admin` entry's caller; `operationOver` adds it to its deps. */
export interface PermissionDeps {
  userOf: UserOf;
}

/**
 * What an operation is, as plain data: its resource and action, the name derived from them,
 * who may use it and its CLI and HTTP addresses. A surface that routes before it knows whether
 * an operation is selected reads only this; the operation's implementation joins it by type
 * (`operationOver`). It is the resolved form: `declareOperations` (`./operation-names`) fills
 * in `name`, `cli.command` when the declaration states none, `http.path` and `http.names`.
 */
export interface OperationDeclaration {
  resource: string;
  action: string;
  name: string;
  permission: OperationPermission;
  /**
   * Set when the result carries a secret (a token) that must not enter a model's transcript.
   * A surface whose answer a model reads neither offers nor runs it (`modelMayCall`).
   */
  answersWithSecret?: true;
  /**
   * True when the operation changes nothing in the install. Model surfaces offer it as a read
   * (MCP's `operate_read`, `readOnlyHint`). Required, so no operation is a write by omission.
   * Independent of the HTTP method: a read may need POST for its body, as `attentionFeed` does.
   */
  readOnly: boolean;
  /** What the operation deletes, `null` for nothing; a read has none. See `DeclaredOperation`. */
  deletes?: string | null;
  cli: CliAddress;
  http: OperationHttp;
}

/**
 * A result every surface carries whole: an object, which the CLI prints flat beside its
 * `ok`, so it has no `ok` of its own.
 */
export type OperationResult = Record<string, unknown> & { ok?: never };

export interface Operation<
  Name extends string,
  Deps,
  Input,
  Result extends OperationResult,
  R extends Refusal,
  Code extends R['code'],
> {
  name: Name;
  input: z.ZodType<Input>;
  result: z.ZodType<Result>;
  /**
   * The refusal set and every code `run` can return from it; `run` is checked against them.
   * `input_invalid` comes before `run`, from `parseOperationInput`.
   */
  refusals: { set: RefusalSet<R>; codes: readonly Code[] };
  cli: CliAddress<Input>;
  http: OperationHttp;
  /**
   * Whether `actor` may use the operation, checked before its input is read: the
   * `not_permitted` refusal of an `admin` entry's caller who may not, else nothing.
   * `operationOver` builds it from the declared permission.
   */
  admit(deps: Deps, actor: RunActor): Promise<NotPermittedRefusal | undefined>;
  /** Unexpected failures still throw: a refusal is the caller's to act on, a throw is not. */
  run(
    deps: Deps,
    input: NoInfer<Input>,
    actor: RunActor,
    via: RecordSurface
  ): Promise<OperationOutcome<NoInfer<Result>, Extract<R, { code: NoInfer<Code> }>>>;
}

/**
 * Any operation, as a surface that serves every entry sees it. `run` is a method, so its
 * parameters compare bivariantly and every entry fits; a surface reaches one entry's own
 * types through the helpers below.
 */
export interface AnyOperation extends OperationDeclaration {
  input: z.ZodType;
  result: z.ZodType;
  refusals: { set: RefusalSet<Refusal>; codes: readonly string[] };
  admit(deps: never, actor: RunActor): Promise<NotPermittedRefusal | undefined>;
  run(
    deps: never,
    input: never,
    actor: RunActor,
    via: RecordSurface
  ): Promise<OperationOutcome<OperationResult, Refusal>>;
}

/** An entry's deps: an `admin` entry's also carry the role the table checks. */
type PermittedDeps<P extends OperationPermission, Deps> = P extends 'admin'
  ? Deps & PermissionDeps
  : Deps;

/**
 * How each permission admits a caller, typed against the deps an entry with it reads, so
 * `operationOver` picks one by an entry's permission and its deps stay checked.
 */
type Admitter<P extends OperationPermission> = (
  deps: PermittedDeps<P, unknown>,
  actor: RunActor,
  declaration: OperationDeclaration
) => Promise<NotPermittedRefusal | undefined>;
const admitters: { readonly [P in OperationPermission]: Admitter<P> } = {
  anyone: async () => undefined,
  // The engine decides whether a known caller is permitted; a failed lookup is not a refusal.
  runStarter: async (_deps, actor) => {
    requireStartActor(actor);
    return undefined;
  },
  // `run` refuses an unidentified caller, and the engine another user's run it continues.
  identified: async () => undefined,
  // `run` refuses who may not reach the conversation its input names.
  conversationAccess: async () => undefined,
  // A caller who cannot be looked up throws `UserLookupFailedError`: a failure, not a refusal.
  admin: async (deps, actor, declaration) =>
    (await adminMay(actor, deps.userOf)) ? undefined : adminOnlyRefusal(declaration),
};

/**
 * Whether a caller whose admin standing is `mayAdmin` ({@link adminMay}) may use an entry with
 * `permission`, as far as the role alone decides. Only `admin` is decided by role before the
 * input is read; the others depend on the run or conversation the input names. A surface that
 * teaches operations before any input exists (the chat prompt) reads this.
 */
export function roleAdmits(permission: OperationPermission, mayAdmin: boolean): boolean {
  switch (permission) {
    case 'admin':
      return mayAdmin;
    case 'anyone':
    case 'runStarter':
    case 'identified':
    case 'conversationAccess':
      return true;
  }
}

/** The permissions whose check is the entry's own `run`, which lists `not_permitted`. */
type CheckedInRun = 'runStarter' | 'identified' | 'conversationAccess';

/**
 * Whether the refusals fit the declared permission: only an entry whose `run` checks the
 * caller (a `runStarter`, `identified` or `conversationAccess` entry) returns `not_permitted`, and it must
 * list it. An `admin` entry is refused by the table before `run`, with `not_permitted` from
 * its set; an `anyone` entry refuses no one.
 */
type PermissionRefusals<
  P extends OperationPermission,
  R extends Refusal,
  Code,
> = 'not_permitted' extends Code
  ? P extends CheckedInRun
    ? unknown
    : 'only an entry whose run checks the caller lists not_permitted: the table refuses for an admin entry'
  : P extends CheckedInRun
    ? 'an entry whose run checks the caller lists not_permitted: its run refuses who may not'
    : P extends 'admin'
      ? NotPermittedRefusal extends R
        ? unknown
        : 'an admin entry needs a refusal set with notPermittedRefusalSchema'
      : unknown;

/**
 * Whether the refusals fit a declaration that answers with a secret: `invokeOperation`
 * refuses it on a model surface with `surface_unsupported`, so its set must carry that code.
 */
type SecretRefusals<D extends OperationDeclaration, R extends Refusal> = D extends {
  answersWithSecret: true;
}
  ? SurfaceUnsupportedRefusal extends R
    ? unknown
    : 'an entry that answers with a secret needs a refusal set with surfaceUnsupportedRefusalSchema'
  : unknown;

/**
 * Operations whose `run` reads `Deps`: each joins a declaration to its implementation. The
 * declaration's CLI address is checked against the implementation's input, its permission
 * against the codes `run` returns, and the entry keeps the declaration's own type, so a
 * table can require the declaration it was given. An `admin` entry's deps gain the
 * `userOf` the table reads. Curried, since `Deps` is given and the rest inferred.
 */
export function operationOver<Deps>() {
  return <
    const D extends OperationDeclaration,
    Input,
    Result extends OperationResult,
    R extends Refusal,
    Code extends R['code'],
  >(
    // A generic `D` gets no excess-property check, so a flag that is not an input key is
    // refused explicitly. `Input` is bare here: wrapped in `NoInfer`, a union input's keys
    // do not distribute, and every flag or word that only some variants take would be refused.
    declaration: D & {
      cli: CliAddress<Input> & {
        input: {
          readonly [K in Exclude<keyof D['cli']['input'], InputKey<Input>>]: never;
        } & {
          // A flag is marked required exactly when every variant of the input requires its key.
          readonly [K in keyof D['cli']['input'] & InputKey<Input>]?: Requires<
            Input,
            K
          > extends true
            ? { required: true }
            : { required?: never };
        };
        // A mode flag carries no input, so it may not be named as an input key.
        modeFlag?: {
          flag: Exclude<NonNullable<D['cli']['modeFlag']>['flag'], InputKey<Input>>;
        };
      };
    },
    implementation: Omit<
      Operation<D['name'], Deps, Input, Result, R, Code>,
      keyof OperationDeclaration | 'admit'
    > &
      PermissionRefusals<D['permission'], R, Code> &
      SecretRefusals<D, R>
  ): Operation<D['name'], PermittedDeps<D['permission'], Deps>, Input, Result, R, Code> & D => {
    const admit: Admitter<D['permission']> = admitters[declaration.permission];
    return {
      ...declaration,
      ...implementation,
      admit: (deps, actor) => admit(deps, actor, declaration),
    };
  };
}

type Run<Op extends AnyOperation> = Parameters<Op['run']>;
type Outcome<Op extends AnyOperation> = Awaited<ReturnType<Op['run']>>;

export type DepsOf<Op extends AnyOperation> = Run<Op>[0];
export type InputOf<Op extends AnyOperation> = z.output<Op['input']>;
export type ResultOf<Op extends AnyOperation> = Extract<Outcome<Op>, { ok: true }>['result'];
/**
 * Every refusal the operation can return through a surface: its declared ones,
 * `input_invalid`, for an `admin` entry the table's `not_permitted`, and for an entry that
 * answers with a secret the table's `surface_unsupported`.
 */
export type RefusalOf<Op extends AnyOperation> =
  | Extract<Outcome<Op>, { ok: false }>['refusal']
  | InputInvalidRefusal
  | (Op['permission'] extends 'admin' ? NotPermittedRefusal : never)
  | (Op extends { answersWithSecret: true } ? SurfaceUnsupportedRefusal : never);

/**
 * The refusals {@link RefusalOf} types, as data a surface can print: each code the operation can
 * return, once, with its kind and meaning. `surface_unsupported` is left out: only a surface a
 * model reads refuses with it, and such a surface does not offer the operation.
 */
export function operationRefusals({
  permission,
  refusals,
}: Pick<AnyOperation, 'permission' | 'refusals'>): readonly ({ code: string } & DeclaredRefusal)[] {
  const codes = new Set([...refusals.codes, 'input_invalid']);
  if (permission === 'admin') codes.add('not_permitted');
  return [...codes].map(code => ({ code, ...refusals.set.byCode[code] }));
}

/** A table of operations, each under its own name. */
export type OperationTable = Readonly<Record<string, AnyOperation>>;

/** A table whose keys are checked by type against each entry's `name`. */
export function operationTable<
  const T extends { readonly [K in keyof T]: AnyOperation & { name: K } },
>(table: T): T {
  return table;
}

type Intersection<U> = (U extends unknown ? (u: U) => void : never) extends (i: infer I) => void
  ? I
  : never;

/** What every operation of `T` reads: the intersection of their deps. */
export type TableDeps<T extends OperationTable> = Intersection<DepsOf<T[keyof T]>>;

/**
 * `raw` as `operation`'s input, or the `input_invalid` refusal naming what does not match.
 * Every surface parses through it, so a malformed input is refused the same way everywhere.
 * `missing` is the ways to complete an input that left keys out, each the keys still to give:
 * one way for a flat input, one per open variant for a choice, none when no key is left out.
 * It is for a surface that has its own words for a key; `invokeOperation` does not return it.
 */
export function parseOperationInput<Schema extends z.ZodType>(
  operation: { input: Schema },
  raw: unknown
):
  | { ok: true; input: z.output<Schema> }
  | (RefusedOutcome<InputInvalidRefusal> & { missing: string[][] }) {
  const parsed = operation.input.safeParse(raw);
  if (parsed.success) return { ok: true, input: parsed.data };
  const error = everyVariantError(operation.input, raw) ?? parsed.error;
  return { ok: false, refusal: inputInvalid(error, raw), missing: missingKeys(error, raw) };
}

/**
 * What every variant of a choice refused in `raw`, as one `invalid_union`. zod's own union
 * reports only the variant whose sole complaint is an unknown key, which hides the variant that
 * takes the key and lacks another. `z.xor` always reports them all. Undefined when `input` is
 * not a choice, or when a variant takes `raw`: then a rule on the whole input refused it, and its
 * own message says which. A discriminated choice already reports the variant its tag names.
 */
function everyVariantError(input: z.ZodType, raw: unknown): z.ZodError | undefined {
  if (!(input instanceof z.ZodUnion) || input instanceof z.ZodDiscriminatedUnion) return undefined;
  if (input.options.some(option => z.safeParse(option, raw).success)) return undefined;
  const error = input.def.error as z.core.$ZodErrorMap | undefined;
  return z.xor(input.options, { error }).safeParse(raw).error;
}

/** The value at `path` in `raw`, or undefined where any step of it is absent. */
function valueAt(raw: unknown, path: readonly PropertyKey[]): unknown {
  let value = raw;
  for (const key of path) {
    if (typeof value !== 'object' || value === null) return undefined;
    value = (value as Record<PropertyKey, unknown>)[key];
  }
  return value;
}

/**
 * Whether `issue` is a field left out: a type or union mismatch on a key `raw` lacks. A literal
 * (`yes: true`) reports `invalid_value` instead and keeps its own message, which says what to pass.
 */
function missingIssue(issue: z.core.$ZodIssue, raw: unknown): boolean {
  return (
    (issue.code === 'invalid_type' || issue.code === 'invalid_union') &&
    issue.path.length > 0 &&
    valueAt(raw, issue.path) === undefined
  );
}

/** The keys at the root of the input that `issues` say its schema does not take. */
function strayKeys(issues: readonly z.core.$ZodIssue[]): string[] {
  return issues.flatMap(issue =>
    issue.code === 'unrecognized_keys' && issue.path.length === 0 ? issue.keys : []
  );
}

/**
 * The root keys `issues` ask for that `raw` lacks. Unlike `missingIssue`, a literal left out
 * counts: the caller still has to give its key. A `custom` issue does not say its key is absent.
 */
function absentKeys(issues: readonly z.core.$ZodIssue[], raw: unknown): string[] {
  const absent = issues.filter(
    ({ code, path }) => code !== 'custom' && path.length === 1 && valueAt(raw, path) === undefined
  );
  return [...new Set(absent.map(({ path }) => String(path[0])))];
}

/**
 * What a choice's `variants`, each given as its issues, make of `raw`: the root keys none of
 * them takes (`unknown`), and those `raw` can still mean (`open`), because they take every other
 * key it gives. An open variant that asks for all another asks for, or more, only repeats it
 * and is left out.
 */
function readChoice(
  variants: readonly z.core.$ZodIssue[][],
  raw: unknown
): { unknown: string[]; open: { issues: z.core.$ZodIssue[]; absent: string[] }[] } {
  const [first = [], ...rest] = variants.map(strayKeys);
  const unknown = first.filter(key => rest.every(keys => keys.includes(key)));
  const takesTheRest = variants
    .filter(issues => strayKeys(issues).length === unknown.length)
    .map(issues => ({ issues, absent: absentKeys(issues, raw) }));
  const open = takesTheRest.filter(
    ({ absent }, index) =>
      !takesTheRest.some(
        (other, at) =>
          other.absent.every(key => absent.includes(key)) &&
          (other.absent.length < absent.length || at < index)
      )
  );
  return { unknown, open };
}

/**
 * The ways to complete `raw`, as `parseOperationInput` returns them: what each open variant
 * asks for. There is none beside a key the input does not take, nor when a variant leaves
 * nothing out: that was the caller's choice with a wrong value.
 */
function missingKeys(error: z.ZodError, raw: unknown): string[][] {
  const choice = error.issues.find(
    issue => issue.code === 'invalid_union' && issue.path.length === 0
  );
  const variants = choice?.code === 'invalid_union' ? choice.errors : [error.issues];
  const { unknown, open } = readChoice(variants, raw);
  const ways = open.map(({ absent }) => absent);
  return unknown.length > 0 || ways.some(way => way.length === 0) ? [] : ways;
}

/**
 * The issues to report for `issue`. An input that is a choice fails as one `invalid_union`
 * whose message only states the choice, which would hide a key left out, misspelt or malformed.
 * When the keys given settle the choice, the variant's own issues are reported; otherwise what
 * is wrong whichever variant is meant, then the choice.
 */
function choiceIssues(issue: z.core.$ZodIssue, raw: unknown): readonly z.core.$ZodIssue[] {
  if (issue.code !== 'invalid_union' || issue.path.length > 0) return [issue];
  const { unknown, open } = readChoice(issue.errors, raw);
  const [first = [], ...rest] = open.length > 0 ? open.map(({ issues }) => issues) : issue.errors;
  if (open.length === 1) return first;
  const shared = first.filter(({ path, message }) =>
    rest.every(issues =>
      issues.some(other => other.message === message && other.path.join('.') === path.join('.'))
    )
  );
  if (open.length > 0 || unknown.length === 0) return [...shared, issue];
  // Keys of two variants are mixed, so each variant lists the unknown keys among other ones.
  const message = `Unrecognized key${unknown.length > 1 ? 's' : ''}: ${unknown.map(key => `"${key}"`).join(', ')}`;
  return [{ code: 'unrecognized_keys', keys: unknown, path: [], message }, ...shared, issue];
}

/**
 * The `input_invalid` refusal for what an operation's input schema found wrong in `raw`. A
 * field left out is named once, in one clause listing every missing field, rather than as zod's
 * "expected string, received undefined" per field; every other issue keeps its own message, a
 * choice's as `choiceIssues` reads it.
 * `raw` is read here because zod 4's issues carry no input unless parsed with `reportInput`.
 */
export function inputInvalid(error: z.ZodError, raw: unknown): InputInvalidRefusal {
  const missing: string[] = [];
  const other: string[] = [];
  for (const issue of error.issues.flatMap(found => choiceIssues(found, raw))) {
    const path = issue.path.join('.');
    if (missingIssue(issue, raw)) {
      if (!missing.includes(path)) missing.push(path);
    } else other.push(`${path || 'input'}: ${issue.message}`);
  }
  const clauses =
    missing.length === 0 ? other : [`missing required input: ${missing.join(', ')}`, ...other];
  return { code: 'input_invalid', message: clauses.join('; ') };
}

/**
 * `operation`'s methods as its own types declare them. A surface that serves every entry
 * holds it as a type parameter, so TypeScript reads `admit`, `run` and `input` through
 * `AnyOperation`; an entry's methods take its own deps, and `run` what its `input` parses to,
 * which this restores. Private: every surface runs an entry through `invokeOperation`.
 */
function ownMethods<Op extends AnyOperation>(
  operation: Op
): {
  admit(deps: DepsOf<Op>, actor: RunActor): Promise<NotPermittedRefusal | undefined>;
  run(
    deps: DepsOf<Op>,
    input: InputOf<Op>,
    actor: RunActor,
    via: RecordSurface
  ): Promise<Outcome<Op>>;
} {
  return operation as never;
}

/**
 * The refusal of a caller who may not use an `admin` entry, worded from its declaration so
 * every surface and every entry says the same. It names the entry as its chat tool does, and
 * spells its CLI command only as a labelled aside.
 */
function adminOnlyRefusal(declaration: OperationDeclaration): NotPermittedRefusal {
  return {
    code: 'not_permitted',
    message: `Only the operator or an admin can use ${declaration.name} (on the CLI: \`archon ${declaration.cli.command.join(' ')}\`). ${ADMIN_GRANT}`,
  };
}

/**
 * Run `operation` for `actor`: the one way every surface runs an entry. It checks the
 * declared permission first, so a caller who may not is refused before the input is read;
 * then refuses an entry that answers with a secret on a surface a model reads (the catalogs
 * do not offer it, so this holds for a surface that forgets to filter); then parses `raw` as
 * the input, lets the surface `prepare` it (fill a default only the surface knows), and runs
 * it. A caller who cannot be looked up on an `admin` or `runStarter` entry throws
 * `UserLookupFailedError`: not knowing who asks is a failure, never a refusal.
 */
export async function invokeOperation<Op extends AnyOperation>(
  operation: Op,
  deps: DepsOf<Op>,
  raw: unknown,
  actor: RunActor,
  via: RecordSurface,
  prepare?: (input: InputOf<Op>) => Promise<InputOf<Op>>
): Promise<OperationOutcome<ResultOf<Op>, RefusalOf<Op>>> {
  const own = ownMethods(operation);
  const refused = await own.admit(deps, actor);
  // Only an `admin` entry refuses here, and its refusals include `not_permitted`.
  if (refused !== undefined) return { ok: false, refusal: refused as RefusalOf<Op> };
  // Only an entry that answers with a secret refuses here, and its refusals include it.
  if (!modelMayCall(operation) && readsIntoModel(via))
    return { ok: false, refusal: surfaceUnsupportedRefusal(operation) as RefusalOf<Op> };
  const parsed = parseOperationInput<Op['input']>(operation, raw);
  if (!parsed.ok) return { ok: false, refusal: parsed.refusal };
  const input = prepare === undefined ? parsed.input : await prepare(parsed.input);
  return own.run(deps, input, actor, via);
}

/** The names of `table`'s entries. */
export function operationNames<T extends OperationTable>(table: T): (keyof T & string)[] {
  return Object.keys(table);
}

/**
 * The deps a whole table reads, as what entry `name` reads. `TableDeps<T>` is the
 * intersection of every entry's deps, so it is each entry's; TypeScript cannot see that
 * through a key that is a type parameter.
 */
export function depsOf<T extends OperationTable, N extends keyof T>(
  _table: T,
  deps: TableDeps<T>,
  _name: N
): DepsOf<T[N]> {
  return deps as DepsOf<T[N]>;
}
