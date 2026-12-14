import type { ParseArgsConfig } from 'util';
import { CHAT_PROJECT_ID_ARG } from '@archon/paths/workflow-scope';
import type { CliFlagKind, OperationDeclaration } from '@archon/core/operations/operation';
// Plain data: the one core module CLI startup may load (`check:cli-import-boundary`).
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
  branch: { type: 'string', short: 'b' },
  from: { type: 'string' },
  'from-branch': { type: 'string' },
  base: { type: 'string' },
  'base-branch': { type: 'string' },
  'workflow-source': { type: 'string' },
  'no-worktree': { type: 'boolean' },
  folder: { type: 'boolean' },
  container: { type: 'boolean' },
  // Between-run continuation (#2747). Run-id only — no name-based newest-wins.
  adopt: { type: 'string' },
  supersedes: { type: 'string' },
  open: { type: 'boolean' },
  spawn: { type: 'boolean' },
  providers: { type: 'string' },
  quiet: { type: 'boolean', short: 'q' },
  verbose: { type: 'boolean', short: 'v' },
  json: { type: 'boolean' },
  throughput: { type: 'boolean' },
  events: { type: 'boolean' },
  watch: { type: 'boolean' },
  // `workflow wake --sources <file>`: the sources file for this process; the wake job passes it.
  sources: { type: 'string' },
  event: { type: 'string' },
  'resume-at': { type: 'string' },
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
  text: { type: 'string' },
  occurrence: { type: 'string' },
  // Repeatable: `--choose a --choose b` answers a multi_select attention wait with both.
  choose: { type: 'string', multiple: true },
  // `workflow answer --recommended`: answer with the option the pause recommends.
  recommended: { type: 'boolean' },
  // `workflow answer|rule|end|link|pause --as <name>`: the name the answerer declares.
  as: { type: 'string' },
  // Repeatable attention-queue filters and label writes: `--label k=v`, `--set k=v`, `--unset k`.
  label: { type: 'string', multiple: true },
  set: { type: 'string', multiple: true },
  unset: { type: 'string', multiple: true },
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
  'no-wake': { type: 'boolean' },
  scope: { type: 'string' },
  node: { type: 'string' },
  yes: { type: 'boolean' },
  // `workflow cleanup --orphans`: list, or with --yes remove, files of runs with no row.
  orphans: { type: 'boolean' },
  // `workflow cleanup --retention`: list, or with --yes remove, files and streamed provider
  // events of ended runs past retention.days, keeping their rows and other events.
  retention: { type: 'boolean' },
  force: { type: 'boolean' },
  move: { type: 'boolean' },
  'conversation-id': { type: 'string' },
  detach: { type: 'boolean' },
  'no-wait': { type: 'boolean' },
  'no-item': { type: 'boolean' },
  // `trigger fire --priority`, and `workflow priority --clear`.
  priority: { type: 'boolean' },
  clear: { type: 'boolean' },
  all: { type: 'boolean' },
  // `workflow status --lost`: only the runs whose recorded owner does not answer.
  lost: { type: 'boolean' },
  status: { type: 'string' },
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
  // and the directory `archon pack bindings` writes into.
  check: { type: 'boolean' },
  out: { type: 'string' },
  stubs: { type: 'string' },
  'stubs-init': { type: 'string' },
  'default-stubs': { type: 'boolean' },
  'exec-code': { type: 'boolean' },
  'pause-at-gates': { type: 'boolean' },
  // Repeatable: `--input a=1 --input b=2` yields ['a=1', 'b=2'] (#2554).
  input: { type: 'string', multiple: true },
  // Repeatable `name=path`: the input's value is the file's contents, read once at the
  // invocation gate.
  'input-file': { type: 'string', multiple: true },
  // Repeatable sparse tier/@alias rebinding for one workflow invocation (#2481).
  model: { type: 'string', multiple: true },
  binding: { type: 'string' },
  config: { type: 'string' },
  'config-from-run': { type: 'string' },
  host: { type: 'string' },
  'delivery-id': { type: 'string' },
  item: { type: 'string' },
  // `workflow runs --item-of <run-id>`: read the item a run belongs to; `workflow link`,
  // `merged`, `landing` and `change` write on it.
  'item-of': { type: 'string' },
  // `workflow result <run-id> --project-of <run-id>`: read a run only in the project of this run.
  'project-of': { type: 'string' },
  // `workflow rule --withdraw <ruling-id>`.
  withdraw: { type: 'string' },
  // `workflow merged --change <ref> --at <ISO> --commit <sha>`: the merge the forge reported;
  // `workflow change --change <ref>`: the change proposed for the item.
  change: { type: 'string' },
  at: { type: 'string' },
  commit: { type: 'string' },
  // `workflow link --item <key> --kind <kind> --to <key>`, or `workflow link --end <link-id>`.
  kind: { type: 'string' },
  to: { type: 'string' },
  end: { type: 'string' },
  // `update --ref <ref>`: the commit to update to. The attention operations declare it too.
  ref: { type: 'string' },
  inputs: { type: 'string' },
  owner: { type: 'string' },
  // `trigger check --require-bindings`: fail when no `on` binding is registered.
  'require-bindings': { type: 'boolean' },
  // `archon pack bindings`: the operator's choices a pack's binding declaration lacks, and
  // `--labellers`, who on this install may start its label bindings. It also reads `--out`,
  // `--config` and `--workflow-source`, declared above.
  repo: { type: 'string' },
  'run-as': { type: 'string' },
  only: { type: 'string' },
  labellers: { type: 'string' },
  // `archon pack bindings --apply`: bring the triggers directory, `--out` and the installed
  // timers in step with the pack's set for the repository. With `--dry-run` it prints the
  // plan only; with `--schedule` it also installs the timers the pack added.
  apply: { type: 'boolean' },
  schedule: { type: 'boolean' },
  // Private sealed handoff appended by the parent of a detached workflow run.
  'internal-detached-run-config': { type: 'string' },
  // Private handoff: the run row the detached parent created before forking (#2872).
  'internal-detached-run-id': { type: 'string' },
  // Private handoff: the run a resume's detached owner continues (`cliContinueRun`).
  'internal-resume-run': { type: 'string' },
  'internal-detached-worktree-identifier': { type: 'string' },
} as const satisfies CliArgOptions;

/** `S` in kebab case: `includeClosed` is `include-closed`. */
type Kebab<S extends string> = S extends `${infer Head}${infer Tail}`
  ? `${Head extends Lowercase<Head> ? Head : `-${Lowercase<Head>}`}${Kebab<Tail>}`
  : S;

/** The CLI flag that fills operation input key `key`: the key in kebab case. */
export function inputFlag<K extends string>(key: K): Kebab<K> {
  return key.replace(/[A-Z]/g, letter => `-${letter.toLowerCase()}`) as Kebab<K>;
}

type CliAddressOf<N extends keyof OperatorDeclarations> = OperatorDeclarations[N]['cli'];

/** The input flags and mode flags the operator operations declare. */
type DeclaredFlag = {
  [N in keyof OperatorDeclarations]:
    | Kebab<keyof CliAddressOf<N>['input'] & string>
    | (CliAddressOf<N> extends { modeFlag: { flag: infer M extends string } } ? M : never);
}[keyof OperatorDeclarations];

/** A flag the CLI parses: every name a command's accepted set may list. */
export type CliFlag = keyof typeof commandArgOptions | DeclaredFlag;

/** The flags every command accepts besides its own (`accepted-flags.ts`). */
export const GLOBAL_FLAGS = [
  'cwd',
  'help',
  'json',
  'quiet',
  'verbose',
] as const satisfies readonly CliFlag[];

const FLAG_OPTIONS: Record<CliFlagKind, CliArgOption> = {
  string: { type: 'string' },
  boolean: { type: 'boolean' },
  strings: { type: 'string', multiple: true },
  // Parsed as text; the command reads a number from it (`readInput`).
  integer: { type: 'string' },
};

/** Each flag an operation's CLI address declares, with its kind: its input flags and mode flag. */
export function declaredFlags({ cli }: Pick<OperationDeclaration, 'cli'>): [string, CliFlagKind][] {
  const flags = Object.entries(cli.input).flatMap(([key, input]): [string, CliFlagKind][] =>
    input === undefined ? [] : [[inputFlag(key), input.kind]]
  );
  return cli.modeFlag === undefined ? flags : [...flags, [cli.modeFlag.flag, 'boolean']];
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
