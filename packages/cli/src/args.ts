import type { ParseArgsConfig } from 'util';
import { CHAT_PROJECT_ID_ARG } from '@archon/paths/workflow-scope';
import type {
  CliFlagKind,
  CliInputFlag,
  OperationDeclaration,
} from '@archon/core/operations/operation';
// Plain data and the names derived from it: the core modules CLI startup may load
// (`check:cli-import-boundary`).
import { kebab, type Kebab } from '@archon/core/operations/operation-names';
import {
  operatorDeclarations,
  type OperatorDeclarations,
} from '@archon/core/operations/operator-declarations';

type CliArgOptions = NonNullable<ParseArgsConfig['options']>;
type CliArgOption = CliArgOptions[string];

// The commands' options for the top-level CLI parse; the operations served add their own
// input flags (`cliArgOptionsServing`). Kept in its own module so tests can import it
// without executing cli.ts (whose import runs main).
const commandArgOptions = {
  [CHAT_PROJECT_ID_ARG]: { type: 'string' },
  // No parser default: main() falls back to the process directory, and `pack bindings`
  // tells an omitted --cwd from one that names the current directory.
  cwd: { type: 'string' },
  help: { type: 'boolean', short: 'h' },
  'base-branch': { type: 'string' },
  'workflow-source': { type: 'string' },
  folder: { type: 'boolean' },
  spawn: { type: 'boolean' },
  providers: { type: 'string' },
  quiet: { type: 'boolean', short: 'q' },
  verbose: { type: 'boolean', short: 'v' },
  json: { type: 'boolean' },
  throughput: { type: 'boolean' },
  events: { type: 'boolean' },
  watch: { type: 'boolean' },
  // `workflow wake --sources <file>`: read by nothing. An earlier version's wake job passes it,
  // and the watch it starts says to move the file.
  sources: { type: 'string' },
  interval: { type: 'string' },
  // `home backup-schedule install --keep <n>`: how many of its backups the schedule keeps.
  keep: { type: 'string' },
  // `home backup-schedule run --schedule-id <id>`: the schedule its backups are marked with and
  // pruned by. Not `--schedule`, which is already a boolean (`pack bindings --apply`).
  'schedule-id': { type: 'string' },
  'run-id': { type: 'string' },
  type: { type: 'string' },
  data: { type: 'string' },
  'data-file': { type: 'string' },
  reason: { type: 'string' },
  // Repeatable: `--choose a --choose b` answers a multi_select attention wait with both.
  choose: { type: 'string', multiple: true },
  // `workflow answer --recommended`: answer with the option the pause recommends.
  recommended: { type: 'boolean' },
  // `workflow answer|pause --as <name>`: the name the answerer declares.
  as: { type: 'string' },
  // Repeatable attention-queue filter: `--label k=v`.
  label: { type: 'string', multiple: true },
  sort: { type: 'string' },
  'count-by': { type: 'string' },
  // `workflow attention --watch --protocol`: the full sync protocol, for programs.
  protocol: { type: 'boolean' },
  // `workflow attention --watch --notices`: also what happened to work nobody has to act on.
  notices: { type: 'boolean' },
  // `workflow attention --watch --after <cursor>`: replay the stream after an earlier line.
  after: { type: 'string' },
  port: { type: 'string' },
  'download-only': { type: 'boolean' },
  // `ai login anthropic --token`: import a Claude Code setup token read from stdin.
  token: { type: 'boolean' },
  'no-wake': { type: 'boolean' },
  scope: { type: 'string' },
  node: { type: 'string' },
  yes: { type: 'boolean' },
  force: { type: 'boolean' },
  move: { type: 'boolean' },
  'no-item': { type: 'boolean' },
  // `trigger fire --priority`.
  priority: { type: 'boolean' },
  all: { type: 'boolean' },
  // `workflow status --lost`: only the runs whose recorded owner does not answer.
  lost: { type: 'boolean' },
  limit: { type: 'string' },
  'if-revision': { type: 'string' },
  prefix: { type: 'string' },
  project: { type: 'string' },
  // `archon metrics` window, subject filter, cohort cut, model and dimension split.
  since: { type: 'string' },
  until: { type: 'string' },
  subject: { type: 'string' },
  compare: { type: 'string' },
  'by-model': { type: 'string' },
  'by-dimension': { type: 'string' },
  install: { type: 'boolean' },
  // `archon skill add --pack <id>`: install the skill an installed workflow pack ships.
  pack: { type: 'string' },
  // `plugin search --kind <kind>`: only plugins of this kind.
  kind: { type: 'string' },
  // `plugin list --updates`: also ask GitHub what an update would install.
  updates: { type: 'boolean' },
  raw: { type: 'boolean' },
  values: { type: 'boolean' },
  lease: { type: 'boolean' },
  'release-lease': { type: 'boolean' },
  held: { type: 'boolean' },
  timeout: { type: 'string' },
  follow: { type: 'boolean' },
  format: { type: 'string' },
  effort: { type: 'string' },
  full: { type: 'boolean' },
  'dry-run': { type: 'boolean' },
  // `archon update`: where the SQLite backup goes, how long to wait for live runs, and the
  // operator's word that a PostgreSQL backup exists.
  'backup-dir': { type: 'string' },
  'wait-minutes': { type: 'string' },
  'database-backed-up': { type: 'boolean' },
  // `archon workflow types`: compare instead of writing. `--out` is the file it writes,
  // and the directory `archon pack bindings` and `archon skill export` write into.
  check: { type: 'boolean' },
  out: { type: 'string' },
  stubs: { type: 'string' },
  'stubs-init': { type: 'string' },
  'default-stubs': { type: 'boolean' },
  'exec-code': { type: 'boolean' },
  // Repeatable: `--input a=1 --input b=2` yields ['a=1', 'b=2'] (#2554).
  input: { type: 'string', multiple: true },
  // Repeatable `name=path`: the input's value is the file's contents.
  'input-file': { type: 'string', multiple: true },
  // Repeatable sparse tier/@alias rebinding for one workflow invocation (#2481).
  model: { type: 'string', multiple: true },
  // `workflow try --source <dir>`: the local checkout the start reads its workflow from.
  source: { type: 'string' },
  binding: { type: 'string' },
  // `trigger fire --rule <pack>/<rule>`: a registered rule in place of its file.
  rule: { type: 'string' },
  config: { type: 'string' },
  host: { type: 'string' },
  'delivery-id': { type: 'string' },
  item: { type: 'string' },
  // Read by no command: parsed so `workflow runs --item-of` is refused with what replaced it
  // (`REPLACED_FLAGS`).
  'item-of': { type: 'string' },
  // `workflow result <run-id> --project-of <run-id>`: read a run only in the project of this run.
  'project-of': { type: 'string' },
  // `home backup-schedule install|run --to <dir>`.
  to: { type: 'string' },
  // `update --ref <ref>`: the commit to update to. The attention operations declare it too.
  ref: { type: 'string' },
  inputs: { type: 'string' },
  owner: { type: 'string' },
  // `trigger check --require-bindings`: fail when no `on` binding is registered.
  'require-bindings': { type: 'boolean' },
  // `trigger set --at <times> --days <days> --time-zone <zone>`: when a clock rule starts.
  at: { type: 'string' },
  days: { type: 'string' },
  'time-zone': { type: 'string' },
  // `archon pack bindings`: the operator's choices a pack's binding declaration lacks, and
  // `--labellers`, who on this install may start its label bindings. It also reads `--out`,
  // `--config`, `--workflow-source` and `--time-zone`, declared above.
  repo: { type: 'string' },
  'run-as': { type: 'string' },
  only: { type: 'string' },
  labellers: { type: 'string' },
  // `archon pack bindings --apply`: bring the triggers directory, the owned event files,
  // `--out` and the installed timers in step with the pack's set for the repository. With
  // `--dry-run` it prints the plan only; with `--schedule` it also installs the timers the pack
  // added; `--source` names the event source for its new event bindings.
  apply: { type: 'boolean' },
  schedule: { type: 'boolean' },
  // `archon event set --no-label|--no-labellers`, `event source set --every <seconds>|--no-observe`,
  // and `event move --from <file>`. They also read `--source`, `--label`, `--labellers` and
  // `--config`, declared above.
  'no-label': { type: 'boolean' },
  'no-labellers': { type: 'boolean' },
  every: { type: 'string' },
  'no-observe': { type: 'boolean' },
  from: { type: 'string' },
  // Private handoff: the run a resume's detached owner continues (`cliContinueRun`).
  'internal-resume-run': { type: 'string' },
  // With it: the operator's request to do finished steps again, as JSON (`rerunRequestSchema`).
  'internal-resume-rerun': { type: 'string' },
} as const satisfies CliArgOptions;

type CliAddressOf<N extends keyof OperatorDeclarations> = OperatorDeclarations[N]['cli'];

/**
 * The flags one declared input is spelled as: its own, and a pairs flag's `files` flag. A secret
 * has none.
 */
type InputFlagNames<F, K extends string> = F extends { kind: 'secret' }
  ? never
  :
      | (F extends { flag: infer S extends string } ? S : Kebab<K>)
      | (F extends { files: { flag: infer S extends string } } ? S : never);

/** The flags one CLI address declares: its input flags, mode flag and switches. */
type AddressFlags<A extends { input: object }> =
  | { [K in keyof A['input'] & string]: InputFlagNames<A['input'][K], K> }[keyof A['input'] &
      string]
  | (A extends { modeFlag: { flag: infer M extends string } } ? M : never)
  | (A extends { switches: infer S } ? keyof S & string : never);

/** The input flags, mode flags and switches the operator operations declare. */
type DeclaredFlag = {
  [N in keyof OperatorDeclarations]: AddressFlags<CliAddressOf<N>>;
}[keyof OperatorDeclarations];

/** A flag the CLI parses: every name a command's accepted set may list. */
export type CliFlag = keyof typeof commandArgOptions | DeclaredFlag;

/** The flags every command accepts besides its own (`accepted-flags.ts`). */
export const GLOBAL_FLAGS = [
  'cwd',
  'help',
  'quiet',
  'verbose',
] as const satisfies readonly CliFlag[];

/**
 * The flags that mean the same wherever they are accepted, so they select no mode and help
 * lists them once, in the global index. `--json` is accepted only where `accepted-flags.ts`
 * lists it.
 */
export const SHARED_FLAGS = [...GLOBAL_FLAGS, 'json'] as const satisfies readonly CliFlag[];

/** The kinds of input a flag carries: a secret is read from standard input. */
type ArgvKind = Exclude<CliFlagKind, 'secret'>;

const FLAG_OPTIONS: Record<ArgvKind, CliArgOption> = {
  string: { type: 'string' },
  // Parsed as text; the command resolves a relative one against its working directory.
  path: { type: 'string' },
  boolean: { type: 'boolean' },
  strings: { type: 'string', multiple: true },
  pairs: { type: 'string', multiple: true },
  // Parsed as text; the command reads a number from it (`readInput`).
  integer: { type: 'string' },
  // Parsed as a path; the command reads the file it names (`readInput`).
  document: { type: 'string' },
};

/** How the flag of input `key` is spelled: its own spelling, else the key in kebab case. */
export function inputFlagName(key: string, input: CliInputFlag): string {
  return input.flag ?? kebab(key);
}

/**
 * Each flag an operation's CLI address declares, with its kind: its input flags (a pairs
 * flag's `files` flag beside it), its mode flag and its switches. The input its word gives
 * (`CliAddress.word`) has no flag, and neither has a secret.
 */
export function declaredFlags({ cli }: Pick<OperationDeclaration, 'cli'>): [string, ArgvKind][] {
  const flags = Object.entries(cli.input).flatMap(([key, input]): [string, ArgvKind][] => {
    if (input === undefined || input.kind === 'secret' || key === cli.word) return [];
    const files: [string, ArgvKind][] =
      input.files !== undefined ? [[input.files.flag, 'pairs']] : [];
    return [[inputFlagName(key, input), input.kind], ...files];
  });
  const switches = Object.keys(cli.switches ?? {}).map((flag): [string, ArgvKind] => [
    flag,
    'boolean',
  ]);
  const mode: [string, ArgvKind][] =
    cli.modeFlag === undefined ? [] : [[cli.modeFlag.flag, 'boolean']];
  return [...flags, ...switches, ...mode];
}

/**
 * The options of a CLI that serves these operations: the commands' options and every input
 * and mode flag a declaration names. One name is one flag for every command, so a declared
 * flag that a command already declares differently is a defect, refused here rather than
 * parsed one way for both.
 */
export function cliArgOptionsServing(
  declarations: Readonly<Record<string, OperationDeclaration>>
): CliArgOptions {
  const options: CliArgOptions = { ...commandArgOptions };
  for (const operation of Object.values(declarations)) {
    for (const [flag, kind] of declaredFlags(operation)) {
      const option = FLAG_OPTIONS[kind];
      const declared = options[flag];
      if (
        declared !== undefined &&
        (declared.type !== option.type || declared.multiple !== option.multiple)
      )
        throw new Error(
          `--${flag} of operation '${operation.name}' is a ${kind} flag, but the CLI already declares it otherwise.`
        );
      options[flag] = declared ?? option;
    }
  }
  return options;
}

/** The options of the CLI as it ships: the commands' and the operator operations'. */
export const cliArgOptions: CliArgOptions = cliArgOptionsServing(operatorDeclarations);
