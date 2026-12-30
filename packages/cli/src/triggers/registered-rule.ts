/**
 * The file of a pack's rule, found by pack, rule and project. A rule counts when it is
 * registered: its file is in the triggers directory, or an installed timer fires it. Only the
 * file is found here; what a fire of it may do is `fireBinding`'s to decide.
 */
import { shellWord } from '@archon/paths/shell-word';
import { projectRefOf } from '@archon/core/operations/attention-queue';
import {
  oncePerCheckout,
  registeredProjectKeyForPath,
} from '@archon/core/services/codebase-checkout-resolver';
import {
  ambiguousProjectNameMessage,
  unknownProjectMessage,
} from '@archon/core/services/project-reference';
import { FireRefusedError } from '@archon/core/workflows/fire-binding';
import type { WorkflowHost } from '@archon/core/workflows/host-store';
import { bindingProjectKey, launchProjectKey } from '@archon/core/workflows/run-ended';
import {
  getTriggersPath,
  readRuleFiles,
  type RuleFile,
} from '@archon/core/workflows/trigger-files';
import { runProject } from '@archon/workflows/attention-queue';
import type { WorkflowRun } from '@archon/workflows/schemas/workflow-run';
import { installedTimers } from './installed-timers';
import type { NativeScheduleOptions } from './native-schedule';

/** A rule as `--rule` names it: `<rule>`, or `<pack>/<rule>`. */
export interface RuleName {
  pack: string | undefined;
  rule: string;
}

/** The run whose node fires, and that node's pack when it has one. */
export interface FiringRun {
  run: WorkflowRun;
  pack: string | undefined;
}

type RuleHost = Pick<WorkflowHost, 'deps' | 'records'>;

/**
 * The pack a rule is named in: its own, else the calling node's.
 * @throws FireRefusedError when neither names one.
 */
export function packOf({ pack, rule }: RuleName, firing: Pick<FiringRun, 'pack'> | null): string {
  const key = pack ?? firing?.pack;
  if (key !== undefined) return key;
  throw new FireRefusedError(
    firing === null
      ? `--rule ${rule} names no pack, and only a node of a pack may leave it out. Write <pack>/${rule}.`
      : `--rule ${rule} names no pack, and the calling node names none either: its workflow is not in a pack, or its run was started by an older Archon. Write <pack>/${rule}.`
  );
}

/** The key of the project a rule is looked up in: the one named, else the calling run's. */
async function projectKeyFor(
  host: RuleHost,
  spec: string | undefined,
  firing: FiringRun | null
): Promise<string> {
  if (spec !== undefined) {
    const found = await projectRefOf(host.records.codebases, spec);
    if (found.kind === 'found') return found.project.key;
    throw new FireRefusedError(
      found.kind === 'ambiguous'
        ? ambiguousProjectNameMessage(spec, found.candidates)
        : unknownProjectMessage(spec, { byKey: true })
    );
  }
  if (firing === null)
    throw new FireRefusedError(
      '--rule needs --project <project> outside a run: the same pack can be registered for several projects.'
    );
  const project = await runProject({ store: host.deps.store }, firing.run);
  if (project !== null) return project.key;
  throw new FireRefusedError(
    `Run ${firing.run.id} is in no project, so its pack's rules cannot be found. Pass --project <project>.`
  );
}

/**
 * The file of the one registered rule `name` names in the project. Without a pack it is the
 * calling node's, and without `project` the calling run's.
 * @throws FireRefusedError naming what was found, when that is no rule or several.
 */
export async function registeredRuleFile(
  host: RuleHost,
  named: { name: RuleName; project: string | undefined },
  firing: FiringRun | null,
  schedules: NativeScheduleOptions
): Promise<string> {
  const pack = packOf(named.name, firing);
  const { rule } = named.name;
  const project = await projectKeyFor(host, named.project, firing);
  const timers = await installedTimers(schedules);
  const { rules, unread } = await readRuleFiles(
    getTriggersPath(),
    timers.flatMap(({ configPath }) => configPath ?? [])
  );
  const projectKeyOf = oncePerCheckout(
    launchProjectKey(cwd => registeredProjectKeyForPath(cwd, host.records.codebases))
  );
  const matches: RuleFile[] = [];
  for (const file of rules) {
    if (file.pack.key !== pack || file.pack.binding !== rule) continue;
    if ((await bindingProjectKey(file, { projectKeyOf })) === project) matches.push(file);
  }
  const [match, ...others] = matches;
  const wanted = `rule '${rule}' of pack '${pack}' in project '${project}'`;
  if (match === undefined)
    throw new FireRefusedError(
      notRegistered(wanted, pack, {
        similar: rules.filter(file => file.pack.key === pack || file.pack.binding === rule),
        unread: [
          ...unread.map(({ reason }) => reason),
          ...timers.flatMap(({ job }) => ('unreadable' in job ? job.unreadable : [])),
        ],
      })
    );
  if (others.length > 0)
    throw new FireRefusedError(
      [
        `${String(matches.length)} registered files are ${wanted}, so which one to fire is not clear. Fire the one you mean by its path (--binding <file>, or trigger.fire('<file>') in a script):`,
        ...matches.map(({ file }) => `  ${file}`),
      ].join('\n')
    );
  return match.file;
}

/** Why no rule was found, with what is registered instead and how a rule becomes registered. */
function notRegistered(
  wanted: string,
  pack: string,
  found: { similar: readonly RuleFile[]; unread: readonly string[] }
): string {
  return [
    `No registered file is ${wanted}. Nothing was recorded or started.`,
    ...(found.similar.length === 0
      ? ['No rule of that pack or name is registered for any project.']
      : [
          'Registered rules of that pack or name:',
          ...found.similar.map(
            ({ file, pack: { key, binding }, binding: { launch } }) =>
              `  ${key}/${binding}: ${file}, in ${launch.cwd}`
          ),
        ]),
    ...(found.unread.length === 0
      ? []
      : [
          'These do not read, so the rule may be in one of them; archon trigger check says how to fix each:',
          ...found.unread.map(reason => `  ${reason}`),
        ]),
    `archon pack bindings ${shellWord(pack)} --repo <host>/<owner>/<name> --apply registers a pack's rules. A timer counts only while it is scheduled: archon trigger schedule install --binding <its file>. An event rule cannot be fired.`,
  ].join('\n');
}
