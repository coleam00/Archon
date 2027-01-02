/// <reference path="./archon-script.d.ts" />
/**
 * The script API: what a workflow `script:` node running under Bun imports as
 * `archon:script`. The host hands this file's text to the script's process, so it may
 * import only Node and Bun built-ins; its type imports are erased.
 *
 * It is a thin wrapper over the wire every runtime shares: `INPUTS_*` and the engine's
 * environment, JSON on stdout, exit codes, and the host CLI named by `ARCHON_CLI_COMMAND`.
 * A script in another language uses that wire directly.
 *
 * Every export here is public contract for workflow authors. The declaration beside
 * this file is the reviewed record of that surface: it carries these signatures and the
 * contract types they use. Run `bun run generate:script-api-types` after a change.
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type {
  ForgeFailure,
  ForgeOperations,
  ItemChange,
  ItemLanding,
  ItemLink,
  ItemMergeRecorded,
  ItemRead,
  ItemWindow,
  NodeOutcomesListing,
  RunRepositorySource,
  RunResult,
  StartDisposition,
  StateClaimResult,
  StateConflict,
  StateDocumentSummary,
  StateLease,
  StatePatchOp,
  StateRevision,
} from 'archon:script';

function engineEnv(name: string): string {
  const value = process.env[name];
  if (value === undefined || value === '')
    throw new Error(`${name} is not set; the engine supplies it to the script nodes that have one`);
  return value;
}

/**
 * A `with:` binding or workflow input by its declared name, as text; empty when nothing
 * bound it. Pass the name as a string literal: the load-time check that every input a
 * script reads is provided sees only `input('<name>')` written out in the node's own script.
 * It reads the file the engine lists in `ARCHON_ENV_FILES`, so the value is whole at every
 * size, also when it is too large for the environment.
 */
export function input(name: string): string {
  // The engine's `inputEnvKey` folding, copied because this file imports only built-ins;
  // the workflows package's env-delivery conformance test holds the two together.
  const key = `INPUTS_${name.replace(/-/g, '_').toUpperCase()}`;
  const file = deliveredEnvFiles()[key];
  return file !== undefined ? readFileSync(file, 'utf8') : (process.env[key] ?? '');
}

/** `ARCHON_ENV_FILES`: env key to the file the engine delivered its value in. */
function deliveredEnvFiles(): Record<string, string> {
  const raw = process.env.ARCHON_ENV_FILES;
  if (raw === undefined || raw === '') return {};
  try {
    return JSON.parse(raw) as Record<string, string>;
  } catch (error) {
    throw new Error(`ARCHON_ENV_FILES is not a JSON object of env key to file path: ${raw}`, {
      cause: error,
    });
  }
}

/** This run's id. */
export function runId(): string {
  return engineEnv('WORKFLOW_ID');
}

/** This run's artifact directory. */
export function artifactsDir(): string {
  return engineEnv('ARTIFACTS_DIR');
}

/** The directory of the pack the running workflow belongs to. Throws outside a pack. */
export function packDir(): string {
  return engineEnv('PACK_DIR');
}

/** The node's result: one JSON document on stdout. Call it once. */
export function emit(value: unknown): void {
  console.log(JSON.stringify(value));
}

/**
 * The node's refusal: the reason on stderr and exit code 1. Return after calling it.
 *
 * It sets the exit code instead of exiting, and a script must do the same: Bun's
 * `process.exit()` does not drain stdout, so a large result written to a pipe arrives
 * cut short and reads as a complete one.
 */
export function refuse(reason: string): void {
  console.error(reason);
  process.exitCode = 1;
}

/**
 * The host CLI did not do what was asked: it refused, it failed, or it gave no usable answer.
 * When it refused a write, such as a state value that is too large or a name that is not
 * allowed, nothing was written. When it failed or gave no answer, the write may have happened.
 */
export class HostCommandError extends Error {
  constructor(
    /** The command without its arguments, such as `forge pr.view` or `state put`. */
    readonly command: string,
    readonly exitCode: number | null,
    detail: string
  ) {
    const what = exitCode === null ? 'could not run' : `failed (exit ${String(exitCode)})`;
    super(`archon ${command} ${what}${detail === '' ? '' : `: ${detail}`}`);
    this.name = 'HostCommandError';
  }
}

/**
 * The host refused an item write and wrote nothing. `reason` is a fixed code: `no_item` when
 * the run is on no item (`exitCode` null: nothing was sent), a refusal's code from the operator
 * operation (`input_invalid`, `not_permitted`, ...; exit 2), or `dry_run` when a dry run makes
 * the call (exit 2). When the CLI was called wrongly, it is that error's text (exit 1).
 */
export class ItemWriteError extends HostCommandError {
  constructor(
    command: string,
    exitCode: number | null,
    readonly reason: string,
    detail: string = reason
  ) {
    super(command, exitCode, detail);
    this.name = 'ItemWriteError';
    this.message = `archon ${command} refused: ${detail}`;
  }
}

interface HostAnswer {
  readonly code: number | null;
  /** The JSON document on stdout; undefined when stdout held none. */
  readonly value: unknown;
  readonly stderr: string;
}

function archon(command: string, args: readonly string[], stdin?: string): HostAnswer {
  let argv: unknown;
  try {
    argv = JSON.parse(process.env.ARCHON_CLI_COMMAND ?? '');
  } catch {
    argv = undefined;
  }
  if (!Array.isArray(argv) || argv.length === 0 || !argv.every(part => typeof part === 'string'))
    throw new HostCommandError(
      command,
      null,
      'ARCHON_CLI_COMMAND is not a JSON string array; the host sets it for script nodes of a host run, and a container run does not receive it'
    );
  const run = Bun.spawnSync([...(argv as string[]), ...command.split(' '), ...args], {
    // Bun spawns with the environment the process started with unless given the live one.
    env: process.env,
    stdin: stdin === undefined ? 'ignore' : Buffer.from(stdin),
    stdout: 'pipe',
    stderr: 'pipe',
    windowsHide: true,
  });
  let value: unknown;
  try {
    value = JSON.parse(run.stdout.toString());
  } catch {
    value = undefined;
  }
  return { code: run.exitCode, value, stderr: run.stderr.toString().trim() };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** The refusal an answer carries: the host looked and decided no (exit 2). */
function refusalOf(answer: HostAnswer): { code: string; reason: string } | undefined {
  const refusal = isRecord(answer.value) ? answer.value.refusal : undefined;
  if (answer.code !== 2 || !isRecord(refusal) || typeof refusal.code !== 'string') return undefined;
  return { code: refusal.code, reason: `${refusal.code}: ${String(refusal.message)}` };
}

/** The host's own account of a failure: its refusal or the `error` it printed, else its stderr. */
function failed(command: string, answer: HostAnswer): HostCommandError {
  const error = isRecord(answer.value) ? answer.value.error : undefined;
  return new HostCommandError(
    command,
    answer.code,
    refusalOf(answer)?.reason ?? (typeof error === 'string' ? error : answer.stderr)
  );
}

/** Runs `use` with a private file holding `value` as JSON, which keeps it out of every argv. */
function withJsonFile<T>(value: unknown, use: (path: string) => T): T {
  const directory = mkdtempSync(join(tmpdir(), 'archon-script-'));
  try {
    const path = join(directory, 'request.json');
    writeFileSync(path, JSON.stringify(value), { mode: 0o600 });
    return use(path);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

/**
 * The host answered that a forge operation failed. `kind` is the typed reason. `mutation`
 * is set for a write and says whether it was refused, applied but unverified, or left
 * with an unknown outcome; never retry a write past an unknown outcome. `retryAt` is when
 * a `rate_limited` limit ends, when the forge reported it. The message ends with the
 * operator's next step when the host gives one, as it does for a missing credential.
 */
export class ForgeError extends Error {
  readonly kind: ForgeFailure['error']['kind'];
  readonly mutation: ForgeFailure['mutation'];
  readonly retryAt: ForgeFailure['error']['retryAt'];
  constructor(
    readonly op: keyof ForgeOperations,
    readonly failure: ForgeFailure
  ) {
    const remedy = failure.remedy === undefined ? '' : `. ${failure.remedy}`;
    super(
      `forge ${op} ${failure.mutation?.outcome ?? 'failed'}: ${failure.error.message}${remedy}`
    );
    this.name = 'ForgeError';
    this.kind = failure.error.kind;
    this.mutation = failure.mutation;
    this.retryAt = failure.error.retryAt;
    // Bun prints every enumerable field of an uncaught error. These repeat the message, and
    // would push earlier output out of the limited text a failed step keeps.
    for (const field of Object.keys(this))
      Object.defineProperty(this, field, { enumerable: false });
  }
}

/**
 * Run one forge operation through the host and return its result.
 *
 * Throws {@link ForgeError} when the host answers with a failure, and
 * {@link HostCommandError} when it gives no answer, in which case a write may or may not
 * have happened. The host validates the request and the result against the forge contract.
 *
 * In a workflow node, a call the forge refused as `rate_limited` without applying anything (a read,
 * or a write whose outcome is `refused`) is resent once by the host after the limit ends,
 * waiting at most 65 minutes, so `forge()` can block that long. A {@link ForgeError} with
 * kind `rate_limited` means the limit outlasted that wait, or the resend was refused too.
 */
export function forge<Op extends keyof ForgeOperations>(
  op: Op,
  request: ForgeOperations[Op]['request']
): ForgeOperations[Op]['result'] {
  const command = `forge ${op}`;
  const answer = withJsonFile(request, path => archon(command, ['--json', '--data-file', path]));
  const response = answer.value;
  if (!isRecord(response) || typeof response.ok !== 'boolean') throw failed(command, answer);
  // Exit 2: the host could not record the answer, in the run's audit or on the run's item.
  // A merge the host could not record on the run's item for want of a forge fact: the merge
  // happened. Either way the host's own reason, with its fix, is passed on, also before a
  // refusal is thrown: a pull request found already merged is refused and still recorded.
  const unrecorded =
    answer.code === 2 ||
    (isRecord(response.itemRecord) && response.itemRecord.reason === 'no_merge_time');
  if (unrecorded)
    console.error(
      answer.stderr || `forge ${op} answered, but the host could not record it on the run.`
    );
  // Also before a failure is thrown: a write that did not verify may have posted its text.
  if (response.textMasked === true)
    console.error(
      `forge ${op}: a known secret, or text in the format of a key, was replaced with [REDACTED] in the text of this write.`
    );
  if (!response.ok) throw new ForgeError(op, response as ForgeFailure);
  // The write was applied, but the forge rewrote the body: the result's `bodyDigest` is the
  // stored body's, not the requested one's.
  if (response.bodyStored === 'differently')
    console.error(
      `forge ${op} applied; the forge stored the body differently than requested, and bodyDigest is the stored body's.`
    );
  const result = response.result;
  if (!isRecord(result) || result.op !== op) throw failed(command, answer);
  // Exit 2 with a result: the operation completed. Reporting a performed write as a failure
  // would invite a retry, so the result is returned.
  if (answer.code !== 0 && answer.code !== 2) throw failed(command, answer);
  return result.value as ForgeOperations[Op]['result'];
}

/** A state document as a read reports it. `revision` is 0 for a name never written. */
export interface StateDocument {
  readonly name: string;
  readonly revision: number;
  /** Null for a deleted or never-written document. */
  readonly value: unknown;
  readonly lease: StateLease | null;
  /** Present on `get` of a deleted document, whose `revision` a recreating put must name. */
  readonly deleted?: true;
}

/** A write's outcome: the revision it made, or why the store refused it without writing. */
export type StateWrite =
  | { readonly ok: true; readonly revision: StateRevision }
  | { readonly ok: false; readonly conflict: StateConflict };

export interface StateWriteOptions {
  /** Refuse the write unless the document is at this revision. */
  readonly ifRevision?: number;
  /** Take the document's lease for this run, or give it back, in the same write. */
  readonly lease?: 'take' | 'release';
  /** Refuse the write unless this run holds the document's live lease. */
  readonly held?: boolean;
}

export interface StateScopeOptions {
  /** Address the install's documents, shared across projects, instead of the project's. */
  readonly install?: boolean;
}

function scopeFlag(options: StateScopeOptions): string[] {
  return options.install ? ['--install'] : [];
}

/**
 * How often `state.update` tries. Only another run's landed write costs a try, so twenty runs
 * making one change each cost the last at most twenty; this leaves room for more.
 */
const UPDATE_TRIES = 50;

function stateWrite(command: string, args: readonly string[], stdin?: string): StateWrite {
  const answer = archon(command, args, stdin);
  if (answer.code === 0 && isRecord(answer.value))
    return { ok: true, revision: answer.value as StateRevision };
  // Exit 3 is the store refusing the write; `reason` says which condition did.
  const reason = isRecord(answer.value) ? answer.value.reason : undefined;
  if (answer.code === 3 && typeof reason === 'string')
    return { ok: false, conflict: reason as StateConflict };
  throw failed(command, answer);
}

function writeFlags(options: StateWriteOptions): string[] {
  return [
    ...(options.ifRevision === undefined ? [] : ['--if-revision', String(options.ifRevision)]),
    ...(options.lease === 'take' ? ['--lease'] : []),
    ...(options.lease === 'release' ? ['--release-lease'] : []),
    ...(options.held ? ['--held'] : []),
  ];
}

function stateRead(command: string, args: readonly string[], field?: string): unknown {
  const answer = archon(command, args);
  if (answer.code !== 0 || !isRecord(answer.value)) throw failed(command, answer);
  return field === undefined ? answer.value : answer.value[field];
}

function prefixFlag(prefix: string | undefined): string[] {
  return prefix === undefined ? [] : ['--prefix', prefix];
}

/**
 * The project's state documents (`archon state`), written as this run and node. `update`,
 * `get` and `put` address the install's documents instead with `{ install: true }`.
 */
export const state = {
  /**
   * Change a document: `change` gets its current value, null when the document does not exist
   * or was deleted, and returns the next one, never null. Returns the revision written. Runs
   * that change one document at once all take effect: when another write lands first, `change`
   * runs again on the new value. So it must not act outside, such as a forge call, a message
   * or a file.
   *
   * `change` is synchronous; when it throws, nothing is written and the error passes through.
   * `T` is the caller's claim about the stored value, which is not checked. Throws after a
   * bounded number of tries, with nothing written, and {@link HostCommandError} when the host
   * refuses the write, with nothing written, or when it fails or gives no answer, in which
   * case the change may have been written.
   */
  update<T>(
    name: string,
    change: (current: T | null) => T,
    options: StateScopeOptions = {}
  ): StateRevision {
    for (let tried = 1; ; tried++) {
      const current = state.get(name, options);
      const next: unknown = change(current.value as T | null);
      if (next instanceof Promise)
        throw new Error(
          `state document '${name}' was not changed: the change function returned a promise; it must be synchronous`
        );
      if (next === null)
        throw new Error(
          `state document '${name}' was not changed: the change function returned null, which means no document; state.delete removes a project's document`
        );
      if (JSON.stringify(next) === undefined)
        throw new Error(
          `state document '${name}' was not changed: the change function returned no JSON value; it must return the next value`
        );
      const written = state.put(name, next, { ...options, ifRevision: current.revision });
      if (written.ok) return written.revision;
      // Refused, so nothing was written. Without a lease option, only a moved revision refuses.
      if (tried === UPDATE_TRIES)
        throw new Error(
          `state document '${name}' was not changed: another write landed first in each of ${String(UPDATE_TRIES)} tries`
        );
      // A random pause, so runs that collided do not collide again in step.
      Bun.sleepSync(Math.random() * 250);
    }
  },
  get(name: string, options: StateScopeOptions = {}): StateDocument {
    return stateRead('state get', [name, ...scopeFlag(options)]) as StateDocument;
  },
  /** Replace the document. `ifRevision` is required: 0 creates it. */
  put(
    name: string,
    value: unknown,
    options: StateWriteOptions & StateScopeOptions & { readonly ifRevision: number }
  ): StateWrite {
    return stateWrite(
      'state put',
      [name, ...scopeFlag(options), ...writeFlags(options)],
      JSON.stringify(value)
    );
  },
  /** Apply `set`, `remove` and `append` operations; without `ifRevision`, to the latest revision. */
  patch(name: string, ops: readonly StatePatchOp[], options: StateWriteOptions = {}): StateWrite {
    return stateWrite('state patch', [name, ...writeFlags(options)], JSON.stringify({ ops }));
  },
  delete(name: string, options: Pick<StateWriteOptions, 'ifRevision' | 'held'> = {}): StateWrite {
    return stateWrite('state delete', [name, ...writeFlags(options)]);
  },
  /** Every document under the prefix, without values. Includes deleted documents. */
  list(prefix?: string): StateDocumentSummary[] {
    return stateRead('state list', prefixFlag(prefix), 'documents') as StateDocumentSummary[];
  },
  /** Every live document under the prefix with its value, in one read. */
  listValues(prefix?: string): StateDocument[] {
    return stateRead(
      'state list',
      [...prefixFlag(prefix), '--values'],
      'documents'
    ) as StateDocument[];
  },
  /**
   * Take the lease of the first candidate whose revision still matches and whose lease
   * is free, ended or this run's own. `claimed` is null when none could be taken;
   * `skipped` says why each earlier candidate was passed over.
   */
  claim(
    candidates: readonly { readonly name: string; readonly ifRevision: number }[]
  ): StateClaimResult {
    const answer = archon('state claim', [], JSON.stringify(candidates));
    // Exit 2 is "nothing claimable", an answer with its own code.
    if ((answer.code !== 0 && answer.code !== 2) || !isRecord(answer.value))
      throw failed('state claim', answer);
    return answer.value as StateClaimResult;
  },
};

/**
 * What every node of this run has recorded so far (`$NODE_OUTCOMES_FILE`), as the engine
 * listed it when this node started.
 */
export function outcomes(): NodeOutcomesListing {
  return JSON.parse(readFileSync(engineEnv('NODE_OUTCOMES_FILE'), 'utf8')) as NodeOutcomesListing;
}

/**
 * The item this run belongs to (`archon item get --run`): the item of the run's
 * root, since a `workflow:` child carries none of its own. It holds the item's runs, open
 * questions, and its answers and rulings in one list, oldest first; a withdrawn ruling
 * stays, with `withdrawn` set. `links` holds every link from or to the item, each with
 * its direction and the other item; an ended link stays, with `ended` set. Null when the
 * run is on no item. Read it in a `script:` node and `emit()` what a later node needs; the
 * engine hands rulings and links to no node itself.
 * A container run cannot call it, as it cannot call `state`.
 */
export function item(): ItemRead | null {
  const answer = archon('item get', ['--run', runId(), '--json']);
  if (answer.code === 0 && isRecord(answer.value)) {
    // The table's envelope; the item is the rest.
    const { ok: _, ...read } = answer.value;
    return read as ItemRead;
  }
  if (refusalOf(answer)?.code === 'no_item') return null;
  throw failed('item get', answer);
}

/**
 * The repository this run acts on, the one its `forge(...)` calls are for. The pack's `forge.repository` inputs win when the run sets both;
 * otherwise it is the project's registered repository URL, resolved through the forge
 * plugin that claims it. Null when the run has neither, or no plugin claims the URL. The
 * checkout's git remotes are never read. Each call asks again; a remote resolves through
 * the host every time.
 *
 * Throws {@link ForgeError} when the forge fails to resolve the URL and
 * {@link HostCommandError} when the engine supplied no value: a container run cannot call
 * it, as it cannot call `item()`. The result passes unchanged as a later forge request's
 * `repo`.
 */
export function repository():
  | Extract<ForgeOperations['resolve']['result'], { kind: 'resolved' }>['repo']
  | null {
  const raw = process.env.ARCHON_RUN_REPOSITORY;
  if (raw === undefined || raw === '')
    throw new HostCommandError(
      'forge resolve',
      null,
      'ARCHON_RUN_REPOSITORY is not set; the engine supplies it to script nodes of a host run, and a container run does not receive it'
    );
  const source = JSON.parse(raw) as RunRepositorySource;
  if (source === null) return null;
  if ('repo' in source) return source.repo;
  const resolved = forge('resolve', { remote: source.remote });
  return resolved.kind === 'resolved' ? resolved.repo : null;
}

/**
 * Write on this run's own item through an operator operation, which names its item by project
 * and key: the item is the one {@link item} reads, so neither a key nor the script's directory
 * can point elsewhere. `args` gets that item's key and returns the operation's flags after
 * `--project`: usually `--item` with the key, though a link to the run's item names it `--to`.
 * The one way a script writes on its own item.
 */
function ownItemWrite(
  command: string,
  args: (ownKey: string) => readonly string[]
): Record<string, unknown> {
  const own = item();
  if (own === null) throw new ItemWriteError(command, null, 'no_item');
  const answer = archon(command, [
    '--project',
    // The id: the key can also be another project's name, which is refused as ambiguous.
    own.project?.id ?? own.item.projectKey,
    ...args(own.item.key),
    '--json',
  ]);
  const value = isRecord(answer.value) ? answer.value : {};
  if (answer.code === 0 && value.ok === true) {
    // The table's envelope; the result is the rest.
    const { ok: _, ...result } = value;
    return result;
  }
  // A refusal is the operation's, or `dry_run`; exit 1 with an `error` is a usage error.
  const refusal = refusalOf(answer);
  if (refusal !== undefined) throw new ItemWriteError(command, 2, refusal.code, refusal.reason);
  if (answer.code === 1 && typeof value.error === 'string')
    throw new ItemWriteError(command, 1, value.error);
  throw failed(command, answer);
}

/** One end of a link: the run's own item is the other. Exactly one of `to` and `from`. */
export type ItemLinkRequest =
  | { readonly kind: ItemLink['kind']; readonly to: string; readonly from?: never }
  | { readonly kind: ItemLink['kind']; readonly from: string; readonly to?: never };

/**
 * Record a link (`archon link record`) from this run's own item, the one `item()` reads, to
 * the item `to` names, or to it from the item `from` names, in the own item's project.
 * `created` is false when the same active link was already recorded. Throws
 * {@link ItemWriteError} on a refusal (`no_item` when the run is on no item, `self_link`,
 * `input_invalid` for a kind that is not one), and {@link HostCommandError} when the host
 * gives no answer, in which case the link may or may not have been recorded.
 * A container run cannot call it, as it has no host CLI.
 */
export function linkItem(request: ItemLinkRequest): ItemLink & { readonly created: boolean } {
  const { link, created } = ownItemWrite('link record', key => {
    const [from, to] = request.to !== undefined ? [key, request.to] : [request.from, key];
    return ['--item', from, '--kind', request.kind, '--to', to];
  }) as { link: ItemLink; created: boolean };
  return { ...link, created };
}

/**
 * Record that this run's own item's change merged (`archon item merge-record`), as the forge
 * reported it: `change` names the change, such as a pull request URL, `at` is an ISO time
 * with an offset, `commit` the full merge commit when the forge gave one. Recorded once:
 * `recorded` is false when the item already carried a merge, and `merge` is then that one; the
 * item's current pull request reads as merged when `change` names it, first merge or not.
 * Throws {@link ItemWriteError} on a refusal (`no_item` when the run is on no item), and
 * {@link HostCommandError} when the host gives no answer, in which case the merge may or
 * may not have been recorded. A container run cannot call it, as it has no host CLI.
 * A `pr.merge` through {@link forge} on a run with an item records the merge by itself
 * when the forge plugin reports its merge time; calling this afterwards keeps that record.
 * A merge made any other way, such as `gh pr merge`, is recorded by the end of a run on the
 * item once the item has a change ({@link recordChange}).
 */
export function recordMerge(merge: {
  readonly change: string;
  readonly at: string;
  readonly commit?: string | null;
}): ItemMergeRecorded {
  const args = ['--change', merge.change, '--at', merge.at];
  if (typeof merge.commit === 'string') args.push('--commit', merge.commit);
  return ownItemWrite('item merge-record', key => ['--item', key, ...args]) as ItemMergeRecorded;
}

/**
 * Record the branch this run's own item's change lands on (`archon landing record`);
 * recording again replaces it. Throws {@link ItemWriteError} on a refusal (`no_item` when
 * the run is on no item, or the operation's refusal code, such as `not_permitted`), and
 * {@link HostCommandError} when the host gives no answer, in which case the branch may or
 * may not have been recorded.
 * A container run cannot call it, as it has no host CLI.
 * A `pr.merge` through {@link forge} on a run with an item records the merged pull
 * request's base branch by itself, with the merge, when the forge plugin reports its merge
 * time, and so does a run's end that finds the item's change merged ({@link recordChange});
 * recording the same branch afterwards changes nothing.
 */
export function recordLanding(branch: string): ItemLanding {
  return ownItemWrite('landing record', key => ['--item', key, '--branch', branch])
    .landing as ItemLanding;
}

/**
 * Record the change proposed for this run's own item, such as its pull request URL
 * (`archon item change-record`), with the forge's `number` for it, which the reads of runs and
 * items show beside it; recording again replaces both. When a run on the item ends and
 * the item has no merge on record, the engine reads the forge through the change and
 * records a merge it reports, with its landing branch, however the change was merged.
 * A `pr.create` through {@link forge} on a run with an item records the pull request by
 * itself. Throws {@link ItemWriteError} on a refusal (`no_item` when the run is on no item),
 * and {@link HostCommandError} when the host gives no answer, in which case the change may
 * or may not have been recorded. A container run cannot call it, as it has no host CLI.
 */
export function recordChange(
  change: string,
  { number }: { readonly number?: number } = {}
): ItemChange {
  const args = ['--change', change];
  if (number !== undefined) args.push('--number', String(number));
  return ownItemWrite('item change-record', key => ['--item', key, ...args]) as ItemChange;
}

/**
 * Set what this run's own item, the one {@link item} reads, is called (`archon item
 * title-set`); setting it again replaces it. Every read of the item returns it beside the
 * key. Throws {@link ItemWriteError} on a refusal (`no_item` when the run is on no item,
 * `input_invalid` for a title that is empty or too long), and {@link HostCommandError} when
 * the host gives no answer, in which case the title may or may not have been set.
 * A container run cannot call it, as it has no host CLI.
 */
export function recordTitle(title: string): ItemRead['item'] {
  return ownItemWrite('item title-set', key => ['--item', key, '--title', title])
    .item as ItemRead['item'];
}

/**
 * A page of this project's items with a run started in a window (`archon workflow
 * items`), each read as `item()` reads one, with all its runs. `since` and `until` take
 * `archon metrics` syntax (default the last 30 days); `limit` is at most 100. Pass a page's
 * `next` as `after`, alone, to read the following page; `next` is null on the last.
 */
export function items(
  query: { since?: string; until?: string; limit?: number; after?: string } = {}
): ItemWindow {
  const args = ['--json'];
  if (query.since !== undefined) args.push('--since', query.since);
  if (query.until !== undefined) args.push('--until', query.until);
  if (query.limit !== undefined) args.push('--limit', String(query.limit));
  if (query.after !== undefined) args.push('--after', query.after);
  const answer = archon('workflow items', args);
  if (answer.code !== 0 || !isRecord(answer.value)) throw failed('workflow items', answer);
  return answer.value as ItemWindow;
}

/**
 * Another run of this project by its full id (`archon workflow result`), such as one an
 * `items()` read lists with `hasResult`: its status, the outcome it ended with, and
 * `result`, the value a `result_of` input naming it reads. `result.kind` is `'none'`, with
 * the reason, for a run still active, one that did not complete, one with no `returns:`,
 * and one whose result is text past the output cap. Throws `HostCommandError` when the
 * host refuses (`unknown_run`, or `other_project` for a run of another project; `exitCode` is
 * then 2 and the message ends with the code and its text) or gives no answer. A container run
 * cannot call it, as it cannot call `item()`.
 */
export function runResult(id: string): RunResult {
  const answer = archon('workflow result', [id, '--project-of', runId(), '--json']);
  if (answer.code === 0 && isRecord(answer.value)) return answer.value as RunResult;
  throw failed('workflow result', answer);
}

/**
 * Tell whoever watches the attention stream what this run did (`archon workflow notice`):
 * one short line, with labels a reader filters and counts by. It asks nothing of anyone:
 * the run does not pause and nobody can answer. Emit one when something real happened,
 * not for a pass that found nothing to do. Throws `HostCommandError` when the host
 * refuses it, with `exitCode` 2: text over the length bound or with a line break, or a run past
 * its notice limit.
 */
export function notice(text: string, labels: Readonly<Record<string, string>> = {}): void {
  const pairs = Object.entries(labels).flatMap(([key, value]) => ['--label', `${key}=${value}`]);
  // After `--`, so text that starts with a dash is not read as a flag.
  const answer = archon('workflow notice', ['--json', ...pairs, '--', text]);
  if (answer.code !== 0) throw failed('workflow notice', answer);
}

export interface TriggerFireOptions {
  /**
   * One delivery id starts at most one run; build it from values a retry repeats. A repeat with
   * the same inputs answers for the start the first fire made: it returns while that start waits
   * or runs and once it completed, and throws, starting nothing, while it stands refused or its
   * run failed or was cancelled.
   */
  readonly deliveryId?: string;
  /**
   * The item the started run is on (`--item`), or `null` for no item (`--no-item`).
   * Left out, a fire from a run on an item inherits it.
   */
  readonly item?: string | null;
  /**
   * The run config layer these starts run on (`--config`), outranking the config the item
   * carries. Relative paths resolve against the script's working directory.
   */
  readonly config?: string;
  /**
   * Tier and `@alias` rebindings for these starts (`--model <name>=<spec>`), as the flag
   * takes them.
   */
  readonly model?: readonly string[];
  /** Give the item these starts are on priority (`--priority`); refused without an item. */
  readonly priority?: boolean;
}

/**
 * Where a fire's start stands now. In a dry run nothing starts: `receiptId` names no receipt, and
 * `disposition` and `run` are null.
 */
export interface TriggerFired {
  /** Its newest receipt: a retry's or a restart's, once one took the first start on. */
  readonly receiptId: string;
  /** The admission its request got; null before it is prepared, as while a hold keeps it. */
  readonly disposition: StartDisposition | null;
  /** Its run as it stands now; null when it has none, or the run was deleted. */
  readonly run: { readonly id: string; readonly status: RunResult['status'] } | null;
}

export const trigger = {
  /**
   * Fire a trigger binding (`archon trigger fire`). `{ rule: 'sweep' }` names a rule of this
   * node's pack, and `{ rule: '<pack>/<rule>' }` one of another, as registered for this run's
   * project; a string is the path of a binding file no pack registered. `inputs` are its event
   * inputs. The run starts under the binding's resource, capacity and overlap policy, and
   * records this run and node as its source. Throws `HostCommandError`, with what happened and
   * what starts the work again, when the start was refused (`exitCode` 2) or its run failed or
   * was cancelled (`exitCode` 1).
   */
  fire(
    binding: string | { readonly rule: string },
    inputs: Readonly<Record<string, unknown>> = {},
    options: TriggerFireOptions = {}
  ): TriggerFired {
    // Stable key order: a delivery's receipt digest covers the inputs as written.
    const sorted = Object.fromEntries(
      Object.entries(inputs).sort(([left], [right]) => (left < right ? -1 : 1))
    );
    const delivery = options.deliveryId === undefined ? [] : ['--delivery-id', options.deliveryId];
    const item =
      options.item === undefined
        ? []
        : options.item === null
          ? ['--no-item']
          : ['--item', options.item];
    const config = options.config === undefined ? [] : ['--config', options.config];
    const model = (options.model ?? []).flatMap(spec => ['--model', spec]);
    const answer = withJsonFile(sorted, path =>
      archon('trigger fire', [
        ...(typeof binding === 'string' ? ['--binding', binding] : ['--rule', binding.rule]),
        ...config,
        ...model,
        ...(options.priority === true ? ['--priority'] : []),
        ...delivery,
        ...item,
        '--inputs',
        path,
      ])
    );
    const receipt = answer.value;
    if (answer.code !== 0 || !isRecord(receipt) || typeof receipt.id !== 'string')
      throw failed('trigger fire', answer);
    const fired: unknown = Array.isArray(receipt.bindings) ? receipt.bindings[0] : undefined;
    const disposition = isRecord(fired) && isRecord(fired.disposition) ? fired.disposition : null;
    const run = isRecord(fired) && isRecord(fired.run) ? (fired.run as RunResult) : null;
    return {
      receiptId: receipt.id,
      disposition: disposition as StartDisposition | null,
      run: run && { id: run.id, status: run.status },
    };
  },
};
