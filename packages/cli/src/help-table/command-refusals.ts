/**
 * The codes a command outside the operator table refuses with, and what each means: the one
 * declaration `refused` accepts a code from (`utils/print-refusal`) and `--help` prints. Every
 * command whose exit codes list the refusal has an entry (`RefusingPath`). A code the operator
 * table already has keeps its meaning, and comes from there where its text holds here too.
 *
 * It loads core modules, though no operation, so only `printHelpFor` loads it, for the help of
 * one command; anything else imports it type-only.
 */
import { backupRefusals } from '@archon/core/operations/home-backup-refusal';
import type { DeclaredRefusal, Refusal } from '@archon/core/operations/operation';
import { notPermittedRefusals } from '@archon/core/operations/run-authorization';
import { projectTargetRefusals, runTargetRefusals } from '@archon/core/operations/run-target';
import { workflowValidateRefusals } from '@archon/core/operations/workflow-validate-refusal';
import { formatSpecLine, type HelpCommand, type HelpSection } from '../help';
import type { RefusingPath } from '../utils/exit-codes';

type Meanings = Readonly<Record<string, Pick<DeclaredRefusal, 'meaning'>>>;

const { unknown_item, item_unreadable, no_run } = runTargetRefusals;
const { store_not_copyable, destination_inside_home } = backupRefusals.byCode;

const unknown_run = { meaning: 'No run has this id.' };
const endedStart = {
  meaning: 'No run has this id. When a start had it, the message says how that start ended.',
};
const run_ambiguous = {
  meaning:
    'The short id matches several runs of the project. candidates lists their full ids; pass one.',
};
const no_project = { meaning: 'The command needs a registered project, and none was found.' };
const unknown_workflow = {
  meaning: 'No workflow has this name. The message names those that come close.',
};
const unknown_pack = {
  meaning:
    'No workflow of this pack was found. The message names the same pack under another key, and the files that do not load.',
};
const unknown_binding = { meaning: 'No registered binding has this id.' };
const binding_ambiguous = {
  meaning: 'Several files hold a binding with this id. The message names them.',
};
const unknown_source = {
  meaning: 'No event source has this id. The message lists the configured ones.',
};
const source_ambiguous = {
  meaning: 'Several event sources match. The message names them.',
};
const source_refused = {
  meaning: "The source's plugin does not accept the change, so nothing was changed.",
};
const schedule_differs = {
  meaning:
    'An installed job differs from this one. The message says in what, and how to remove it first.',
};

export const commandRefusals = {
  'event add': {
    no_source: { meaning: 'No event source is configured, so the binding has nowhere to go.' },
    unknown_source,
    source_ambiguous,
    not_moved: {
      meaning:
        'The install still names an old sources file that may hold this binding. Move it in first with archon event move.',
    },
    source_refused,
  },
  'event move': {
    files_differ: {
      meaning: 'Two of the files hold different versions of one entry. Name the one to move.',
    },
  },
  'event remove': { unknown_binding, binding_ambiguous },
  'event set': {
    unknown_binding,
    binding_ambiguous,
    unknown_source,
    source_ambiguous,
    source_refused,
  },
  'event source add': {
    source_exists: { meaning: 'A source with this id is already configured.' },
    source_refused,
  },
  'event source remove': {
    unknown_source,
    source_ambiguous,
    source_in_use: { meaning: 'The source still has bindings. Remove each of them first.' },
  },
  'event source set': { unknown_source, source_ambiguous, source_refused },
  'home backup-schedule': {
    store_not_copyable,
    destination_inside_home,
    setting_outside_home_env: {
      meaning:
        "The scheduled job would not see a setting this command sees. Set it in the home's .env first.",
    },
    schedule_differs,
  },
  'isolation cleanup schedule': { schedule_differs },
  metrics: {
    ...projectTargetRefusals,
    unknown_node: { meaning: 'No run ran the --by-model node.' },
    unknown_dimension: { meaning: 'No record has the --by-dimension key.' },
  },
  'pack bindings': {
    unknown_pack,
    no_bindings: { meaning: 'The pack declares no bindings.' },
    unknown_binding: { meaning: 'The pack does not declare a binding that --only names.' },
  },
  'pack graph': { unknown_pack },
  'project config': projectTargetRefusals,
  'start inspect': {
    unknown_start: { meaning: 'No start and no start receipt has this id.' },
  },
  'trigger fire': {
    ...projectTargetRefusals,
    no_project: { meaning: 'The calling run is in no project. Pass --project.' },
    unknown_rule: {
      meaning: 'No registered file is this rule. The message lists the rules that come close.',
    },
    rule_ambiguous: { meaning: 'Several registered files are this rule. The message lists them.' },
    fire_refused: {
      meaning:
        'The rule cannot start as asked, so nothing was recorded or started. The message says why. A rule that takes the checkout of a run that ended, failed or left asks is always refused, and the message says what to run instead.',
    },
    delivery_conflict: {
      meaning: 'The delivery id was used before with other inputs. Nothing was started.',
    },
    refused: {
      meaning:
        'The start was recorded and then refused, so nothing runs. The message says what starts it again; startId and receiptId name it.',
    },
    withdrawn: {
      meaning:
        'The start of this delivery id was withdrawn, so nothing runs. startId and receiptId name it.',
    },
    replaced: {
      meaning:
        'Later work took the place of the start of this delivery id. startId and receiptId name it.',
    },
    unmatched: {
      meaning: 'The fire was recorded but starts nothing. receiptId names the receipt.',
    },
  },
  'trigger remove': { unknown_binding, binding_ambiguous },
  'trigger schedule': {
    not_schedulable: {
      meaning: 'The binding has a clock, attention or no schedule, so it needs no timer.',
    },
    fire_refused: {
      meaning:
        'The binding cannot start as asked, so nothing was recorded or started. The message says why.',
    },
    schedule_differs,
  },
  'trigger set': {
    unknown_binding,
    binding_ambiguous,
    no_clock: { meaning: 'No time of day starts the binding, so there is none to set.' },
  },
  'validate workflows': {
    unknown_workflow: workflowValidateRefusals.byCode.unknown_workflow,
    no_workflows: { meaning: 'The --workflow-source holds no workflows.' },
  },
  'workflow artifacts': {
    unknown_run: endedStart,
    run_ambiguous,
    not_started: { meaning: 'The id is of a start that still waits, so it has no files yet.' },
    unknown_artifact: {
      meaning:
        "The path is no file of the run: nothing is there, or a directory, or it leaves the run's files.",
    },
  },
  'workflow attention': { ...projectTargetRefusals, unknown_run, run_ambiguous },
  'workflow dry-run': { unknown_workflow },
  'workflow get': { unknown_run: endedStart, run_ambiguous },
  'workflow list': {
    unknown_workflow: {
      meaning:
        'No workflow that a start can run has this name. The message says why a start does not run it, or names those that come close.',
    },
  },
  'workflow notice': {
    invalid: { meaning: 'The text or a label is over its bound or not one line.' },
    run_not_running: { meaning: 'The run no longer runs, so it can say nothing.' },
    run_limit: { meaning: 'The run has recorded as many notices as a run may.' },
  },
  'workflow result': {
    unknown_run: { meaning: 'One of the two ids names no run. The message says which.' },
    no_project: { meaning: 'The run --project-of names is in no project.' },
    other_project: { meaning: 'The run is not in the project of the run --project-of names.' },
  },
  'workflow runs': {
    unknown_item,
    no_item: { meaning: 'The --item-of run is on no item, or no run has this id.' },
  },
  'workflow test': {
    no_fixtures: { meaning: 'There is no fixture to run for this name.' },
  },
  'workflow types': {
    unknown_workflow: { meaning: 'No pack, workflow, file or folder is at this name.' },
    workflow_ambiguous: { meaning: 'Several workflows fit this name. Name one file.' },
  },
  'workflow wait': {
    unknown_run: endedStart,
    run_ambiguous,
    unknown_item,
    item_unreadable,
    no_project,
    no_run,
  },
  'workflow wake': { schedule_differs },
} as const satisfies Readonly<Record<RefusingPath, Meanings>>;

/** The codes any command can refuse with because of who calls it, decided before it runs. */
export const callerRefusals = {
  not_permitted: notPermittedRefusals.not_permitted,
  dry_run: {
    meaning:
      'A dry run or a fixture made the call, and the command can change the install. Nothing was changed.',
  },
} as const satisfies Meanings;

export interface CallerRefusal extends Refusal {
  code: keyof typeof callerRefusals;
}

const refusalRow = ([code, { meaning }]: [string, Meanings[string]]): string =>
  formatSpecLine(code, meaning);

/** The rows of the by-caller codes in `codes`. */
export const callerRefusalRows = (codes: readonly CallerRefusal['code'][]): string[] =>
  codes.map(code => refusalRow([code, callerRefusals[code]]));

/** What the help of one command says of its refusals: its own codes, then those by caller. */
export function commandFacts({ path, byCaller }: HelpCommand): HelpSection[] {
  const declared: Readonly<Record<string, Meanings>> = commandRefusals;
  const own = Object.hasOwn(declared, path) ? Object.entries(declared[path] ?? {}) : [];
  return [
    {
      title: 'Refusals (exit 2, refusal.code):',
      lines: [...own.map(refusalRow), ...callerRefusalRows(byCaller)],
    },
  ];
}
