import { z } from 'zod';
import {
  projectKeyForCodebase,
  projectKeyForStorageRoot,
  resolveRunStorageRoot,
} from '@archon/paths';
import { canonicalPath } from '@archon/paths/canonical-path';
import type { CliCommandHost } from '../utils/command-host';
import { projectRefOf } from '@archon/core/operations/attention-queue';
import { resolveCodebaseForPath } from '@archon/core/services/codebase-checkout-resolver';
import {
  ambiguousProjectNameMessage,
  unknownProjectMessage,
} from '@archon/core/services/project-reference';
import {
  stateDocumentNameSchema,
  stateNamePrefixSchema,
  stateProjectKeySchema,
  stateRevisionNumberSchema,
  statePatchSchema,
  stateValueSchema,
  type stateWriteScopeSchema,
  NULL_VALUE_REFUSAL,
  StateDocumentTooLargeError,
  StatePatchError,
  claimFirstStateDocument,
  stateRefusalReason,
  type StateRefusalReason,
  stateClaimCandidatesSchema,
  type IStateDocumentStore,
  type StateLeaseChange,
  type StateScope,
  type StateWriter,
} from '@archon/workflows/state-document-store';
import { OWN_DOCUMENT_SUBCOMMANDS } from '../accepted-flags';
import { wordRefusal } from '../dispatch-guards';
import { readCallingNode } from '../utils/calling-node';
import { wholeNumber } from '../utils/command-flags';
import { readStdin } from '../utils/data-file';
import { writeJsonLine } from '../utils/stdout';
import { COMMAND_EXITS, type CommandExit } from '../utils/exit-codes';

export class StateProjectResolutionError extends Error {}
export class StateStoreMismatchError extends Error {}
/** `get --raw` on a document whose value is not a string. */
export class StateValueNotTextError extends Error {}
/** A put of `null`, which only a delete can mean. */
export class StateNullValueError extends Error {}
export interface StateCommandOptions {
  cwd: string;
  ifRevision?: string;
  limit?: string;
  prefix?: string;
  /** A project's id, name or key (`owner/repo`); outside a run only. */
  project?: string;
  install?: boolean;
  raw?: boolean;
  values?: boolean;
  /** Inside a run: take the document's lease in this put or patch. */
  lease?: boolean;
  /** Inside a run: give the document's lease back in this put or patch. */
  releaseLease?: boolean;
  /** Inside a run: refuse the put, patch or delete unless the run holds the live lease. */
  held?: boolean;
}

// Scripts branch on these, never on message text.
const EXIT = COMMAND_EXITS.state;
const commands = OWN_DOCUMENT_SUBCOMMANDS.state;
/** Commands that address the scope, not one document. */
const unnamed: readonly StateCommand[] = ['list', 'claim'];

type StateHost = Pick<CliCommandHost, 'deps' | 'records' | 'writers'>;
/** The state documents as `archon state` uses them: the store's reads and the named writes. */
type StateDocuments = Omit<
  IStateDocumentStore,
  'pruneStateRevisions' | 'countPrunableStateRevisions'
>;
type StateCommand = (typeof commands)[number];
type StateInput = z.infer<typeof stateWriteScopeSchema>;
type StateWriteInput = StateInput & { lease?: StateLeaseChange | undefined };

function validateStateOptions(command: StateCommand, options: StateCommandOptions): void {
  if (options.ifRevision !== undefined && !['put', 'patch', 'delete'].includes(command))
    throw new Error('--if-revision is only valid for put, patch or delete');
  if (options.limit !== undefined && command !== 'log')
    throw new Error('--limit is only valid for log');
  if (options.prefix !== undefined && command !== 'list')
    throw new Error('--prefix is only valid for list');
  if (options.values && command !== 'list') throw new Error('--values is only valid for list');
  if (options.raw && !['get', 'put'].includes(command))
    throw new Error('--raw is only valid for get or put');
  if (options.held && !['put', 'patch', 'delete'].includes(command))
    throw new Error('--held is only valid for put, patch or delete');
  if (options.install && options.project !== undefined)
    throw new Error('Use --install or --project, not both');
}

function parseLeaseChange(
  command: StateCommand,
  options: StateCommandOptions
): StateLeaseChange | undefined {
  if (!options.lease && !options.releaseLease) return undefined;
  if (command !== 'put' && command !== 'patch')
    throw new Error('--lease and --release-lease are only valid for put or patch');
  if (options.lease && options.releaseLease)
    throw new Error('Use --lease or --release-lease, not both');
  return options.lease ? 'take' : 'release';
}

/** Reads one argument, or refuses it by name (`what`) with the rule its schema states. */
function parseArgument<T>(what: string, schema: z.ZodType<T>, value: unknown): T {
  const parsed = schema.safeParse(value);
  if (parsed.success) return parsed.data;
  throw new Error(`Invalid ${what}: ${parsed.error.issues[0]?.message ?? 'not accepted'}`);
}

/** `--if-revision` as `archon state` printed it: a token to match, so not every spelling of its number. */
function parseRevision(text: string): number {
  const what = `--if-revision '${text}'`;
  if (!/^(0|[1-9][0-9]*)$/u.test(text)) throw new Error(`Invalid ${what}: expected a whole number`);
  return parseArgument(what, stateRevisionNumberSchema, Number(text));
}

function parseStateArguments(
  subcommand: string | undefined,
  args: string[],
  options: StateCommandOptions
) {
  const command = commands.find(candidate => candidate === subcommand);
  if (!command) throw new Error(wordRefusal(['state'], subcommand));
  const named = !unnamed.includes(command);
  if (args.length !== (named ? 1 : 0))
    throw new Error(
      named ? 'Expected one document name' : `state ${command} takes no document name`
    );
  validateStateOptions(command, options);
  const name = named
    ? parseArgument(`document name '${args[0]}'`, stateDocumentNameSchema, args[0])
    : '';
  const prefix =
    options.prefix === undefined
      ? undefined
      : parseArgument(`--prefix '${options.prefix}'`, stateNamePrefixSchema, options.prefix);
  const ifRevision =
    options.ifRevision === undefined ? undefined : parseRevision(options.ifRevision);
  const lease = parseLeaseChange(command, options);

  const limit =
    options.limit === undefined
      ? undefined
      : parseArgument(
          `--limit '${options.limit}'`,
          z.number().positive('expected at least 1'),
          wholeNumber('--limit <n>', options.limit)
        );
  return { command, name, prefix, ifRevision, limit, lease };
}

function resolveRunWriter(runId: string, env: NodeJS.ProcessEnv): StateWriter {
  return { kind: 'run', ...readCallingNode(runId, env) };
}

async function resolveRunContext(
  store: StateHost['deps']['store'],
  runId: string,
  options: StateCommandOptions,
  env: NodeJS.ProcessEnv,
  storeKind: string | undefined
): Promise<{ projectKey: string | undefined; writer: StateWriter }> {
  let projectKey: string | undefined;
  // Inside a run a node reaches its own project or, explicitly, the install scope.
  if (options.project !== undefined)
    throw new Error('--project is only valid outside a run; a run writes to its own project');
  const run = await store.getWorkflowRun(runId);
  if (!run)
    throw new StateStoreMismatchError(
      `The CLI opened a different store than the engine: ${storeKind ?? 'database'} does not know WORKFLOW_ID ${env.WORKFLOW_ID}`
    );
  const codebase = run.codebase_id ? await store.getCodebase(run.codebase_id) : null;
  const resolved = resolveRunStorageRoot(run, codebase);
  if (resolved) projectKey = projectKeyForStorageRoot(resolved);
  else if (!options.install)
    throw new StateProjectResolutionError('The run has no resolvable project root');
  return { projectKey, writer: resolveRunWriter(run.id, env) };
}

async function resolveOperatorProjectKey(
  host: StateHost,
  options: StateCommandOptions
): Promise<string> {
  // Folder registration stores the canonical path (#2927), so look up the same
  // spelling: a symlinked or Windows 8.3 cwd would otherwise miss its project.
  const cwd = await canonicalPath(options.cwd);
  let { codebase, repoRoot } = await resolveCodebaseForPath(cwd, host.records.codebases);
  if (repoRoot && !codebase) {
    const registered = await host.writers.registerRepository(repoRoot);
    codebase = await host.records.codebases.getCodebase(registered.codebaseId);
    if (!codebase)
      throw new StateProjectResolutionError('Registered project is missing from the store');
  }
  return projectKeyForCodebase(codebase, repoRoot ?? cwd);
}

/**
 * The project key `--project` addresses: the registered project it names, resolved as every
 * other `--project` is, or the text itself as a key. A removed project's documents and an
 * unregistered directory's (`@cwd/...`) have no registration to resolve.
 */
async function resolveNamedProjectKey(host: StateHost, spec: string): Promise<string> {
  const lookup = await projectRefOf(host.records.codebases, spec);
  switch (lookup.kind) {
    case 'found':
      return lookup.project.key;
    case 'ambiguous':
      throw new StateProjectResolutionError(ambiguousProjectNameMessage(spec, lookup.candidates));
    case 'not_found': {
      // Documents of a removed or never registered project stay reachable by its key.
      const key = stateProjectKeySchema.safeParse(spec);
      if (key.success) return key.data;
      throw new StateProjectResolutionError(unknownProjectMessage(spec));
    }
  }
}

async function resolveStateContext(
  host: StateHost,
  options: StateCommandOptions,
  env: NodeJS.ProcessEnv,
  storeKind: string | undefined
): Promise<{ scope: StateScope; writer: StateWriter }> {
  let projectKey: string | undefined;
  let writer: StateWriter;
  if (env.WORKFLOW_ID) {
    ({ projectKey, writer } = await resolveRunContext(
      host.deps.store,
      env.WORKFLOW_ID,
      options,
      env,
      storeKind
    ));
  } else {
    if (env.ARCHON_NODE_EXECUTION) throw new Error('ARCHON_NODE_EXECUTION requires WORKFLOW_ID');
    if (options.project !== undefined)
      projectKey = await resolveNamedProjectKey(host, options.project);
    else if (!options.install) projectKey = await resolveOperatorProjectKey(host, options);
    writer = { kind: 'surface', via: 'cli' };
  }
  const scope: StateScope = options.install
    ? { kind: 'install' }
    : { kind: 'project', key: stateProjectKeySchema.parse(projectKey) };
  return { scope, writer };
}

function stateDocuments({ deps: { store }, writers }: StateHost): StateDocuments {
  return {
    getStateDocument: (scope, name) => store.getStateDocument(scope, name),
    getStateDocuments: (scope, options) => store.getStateDocuments(scope, options),
    listStateDocuments: (scope, options) => store.listStateDocuments(scope, options),
    listStateRevisions: (scope, name, options) => store.listStateRevisions(scope, name, options),
    putStateDocument: writers.putStateDocument,
    patchStateDocument: writers.patchStateDocument,
    deleteStateDocument: writers.deleteStateDocument,
    claimStateDocument: writers.claimStateDocument,
  };
}

async function getStateDocument(store: StateDocuments, scope: StateScope, name: string) {
  // One read: between two, another run could create or delete the document, and the answer
  // would pair one moment's value with another's revision.
  const [latest] = await store.listStateRevisions(scope, name, { limit: 1 });
  if (!latest) return { scope, name, revision: 0, value: null, lease: null };
  const { revision, value, lease } = latest;
  // A deleted document's tombstone is the revision a recreating put must name.
  return value === null
    ? { scope, name, revision, value, lease: null, deleted: true }
    : { scope, name, revision, value, lease };
}

function parseInput(source: string): unknown {
  try {
    return JSON.parse(source);
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    throw new Error('Invalid JSON input');
  }
}

async function putStateDocument(
  store: StateDocuments,
  input: StateWriteInput,
  ifRevision: number | undefined,
  raw: boolean | undefined,
  readInput: () => Promise<string>
) {
  const { scope, name } = input;
  if (ifRevision === undefined) throw new Error('put requires --if-revision');
  const source = await readInput();
  const value = raw
    ? source
    : parseArgument('value on stdin', stateValueSchema, parseInput(source));
  if (value === null) throw new StateNullValueError(`Cannot put '${name}': ${NULL_VALUE_REFUSAL}`);
  return { scope, ...(await store.putStateDocument({ ...input, value, ifRevision })) };
}

async function patchStateDocument(
  store: StateDocuments,
  input: StateWriteInput,
  ifRevision: number | undefined,
  readInput: () => Promise<string>
) {
  const { scope, name } = input;
  const source = await readInput();
  let supplied: unknown;
  try {
    supplied = JSON.parse(source);
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    throw new StatePatchError(name, 0, 'Invalid JSON patch input');
  }
  const parsed = statePatchSchema.pick({ ops: true }).strict().safeParse(supplied);
  if (!parsed.success)
    throw new StatePatchError(
      name,
      0,
      'Invalid patch; expected {ops:[set|remove|append]} with JSON Pointer paths'
    );
  return {
    scope,
    ...(await store.patchStateDocument({
      ...input,
      ops: parsed.data.ops,
      ...(ifRevision !== undefined ? { ifRevision } : {}),
    })),
  };
}

async function claimStateDocuments(
  store: StateDocuments,
  { scope, writer }: StateInput,
  readInput: () => Promise<string>
) {
  if (writer.kind !== 'run') throw new Error('state claim is only valid inside a run');
  const candidates = stateClaimCandidatesSchema.safeParse(parseInput(await readInput()));
  if (!candidates.success)
    throw new Error('Invalid claim input; expected [{"name": "...", "ifRevision": <n>}, ...]');
  return {
    scope,
    ...(await claimFirstStateDocument(store, { scope, writer, candidates: candidates.data })),
  };
}

async function executeStateCommand(
  store: StateDocuments,
  input: StateInput,
  parsed: ReturnType<typeof parseStateArguments>,
  options: StateCommandOptions,
  readInput: () => Promise<string>
): Promise<object> {
  const { scope, name } = input;
  const { command, ifRevision, limit, prefix, lease } = parsed;
  // `lease` is only ever set for put and patch, `held` for put, patch and delete.
  const write: StateWriteInput = {
    ...input,
    ...(lease !== undefined ? { lease } : {}),
    ...(options.held ? { held: true } : {}),
  };
  switch (command) {
    case 'get':
      return getStateDocument(store, scope, name);
    case 'put':
      return putStateDocument(store, write, ifRevision, options.raw, readInput);
    case 'patch':
      return patchStateDocument(store, write, ifRevision, readInput);
    case 'claim':
      return claimStateDocuments(store, input, readInput);
    case 'delete':
      return {
        scope,
        ...(await store.deleteStateDocument({
          ...write,
          ...(ifRevision !== undefined ? { ifRevision } : {}),
        })),
      };
    case 'log':
      return {
        scope,
        name,
        revisions: await store.listStateRevisions(
          scope,
          name,
          limit === undefined ? {} : { limit }
        ),
      };
    case 'list': {
      const filter = prefix === undefined ? {} : { prefix };
      return {
        scope,
        documents: options.values
          ? (await store.getStateDocuments(scope, filter)).map(row => ({
              name: row.name,
              revision: row.revision,
              value: row.value,
              lease: row.lease,
            }))
          : await store.listStateDocuments(scope, filter),
      };
    }
  }
  throw new Error(`Unhandled state subcommand: ${command satisfies never}`);
}

/** Why a write exited `3`; scripts read this, not the message. */
function stateErrorReason(error: unknown): { reason?: StateRefusalReason } {
  const reason = stateRefusalReason(error);
  return reason === undefined ? {} : { reason };
}

function refuseRunOnlyFlags(
  parsed: ReturnType<typeof parseStateArguments>,
  options: StateCommandOptions
): void {
  if (parsed.lease !== undefined)
    throw new Error('--lease and --release-lease are only valid inside a run');
  if (options.held) throw new Error('--held is only valid inside a run');
}

/** Nothing claimable is an answer, not a failure; it has its own exit code. */
function stateResultCode(result: object): CommandExit<'state'> {
  return 'claimed' in result && result.claimed === null ? EXIT.noneClaimed.code : 0;
}

function stateErrorCode(error: unknown): CommandExit<'state'> {
  if (stateRefusalReason(error) !== undefined) return EXIT.conflict.code;
  if (
    error instanceof StateDocumentTooLargeError ||
    error instanceof StatePatchError ||
    error instanceof StateNullValueError ||
    error instanceof StateValueNotTextError
  )
    return EXIT.invalid.code;
  if (error instanceof StateStoreMismatchError) return EXIT.storeMismatch.code;
  return 1;
}

function stateErrorMessage(error: unknown): string {
  // Arguments, input and stored revisions are refused above; this is any other stored record.
  if (error instanceof z.ZodError || error instanceof SyntaxError)
    return 'Archon could not read its own stored data';
  return error instanceof Error ? error.message : String(error);
}

export async function stateCommand(
  host: StateHost,
  subcommand: string | undefined,
  args: string[],
  options: StateCommandOptions,
  dependencies: {
    env?: NodeJS.ProcessEnv;
    readInput?: () => Promise<string>;
    write?: typeof writeJsonLine;
    writeRaw?: (text: string) => Promise<void>;
    storeKind?: string;
  } = {}
): Promise<CommandExit<'state'>> {
  const env = dependencies.env ?? process.env;
  const write = dependencies.write ?? writeJsonLine;
  const store = stateDocuments(host);
  const readInput = dependencies.readInput ?? readStdin;
  const writeRaw =
    dependencies.writeRaw ??
    (async (text: string): Promise<void> => {
      await new Promise<void>((resolve, reject) => {
        process.stdout.write(text, error => (error ? reject(error) : resolve()));
      });
    });
  try {
    const parsed = parseStateArguments(subcommand, args, options);
    const context = await resolveStateContext(host, options, env, dependencies.storeKind);
    const input = { ...context, name: parsed.name };
    if (context.writer.kind !== 'run') refuseRunOnlyFlags(parsed, options);
    if (parsed.command === 'get' && options.raw) {
      const row = await store.getStateDocument(input.scope, input.name);
      if (typeof row?.value !== 'string')
        throw new StateValueNotTextError(`State document '${input.name}' has no text value`);
      await writeRaw(row.value);
    } else {
      const result = await executeStateCommand(store, input, parsed, options, readInput);
      await write(result);
      return stateResultCode(result);
    }
    return 0;
  } catch (error) {
    const code = stateErrorCode(error);
    await write({ ok: false, error: stateErrorMessage(error), code, ...stateErrorReason(error) });
    return code;
  }
}
