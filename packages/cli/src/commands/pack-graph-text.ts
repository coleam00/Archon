/**
 * Lines of `archon pack graph`'s text form: an arrow, the model each role runs on, and the
 * pack's document with its groups.
 */
import type { PackGraph, PackGraphLink } from '@archon/workflows/pack-graph';
import type { ModelBindingLayer } from '@archon/workflows/schemas/model-binding';
import type { StageRule } from '@archon/workflows/stage-roles';

export function arrowText(arrow: PackGraph['arrows'][number]): string {
  const problems = arrow.active ? arrow.installed.problems : [];
  const state = !arrow.active
    ? 'declared, inactive'
    : problems.length > 0
      ? `active, refused: ${problems.join('; ')}`
      : 'active';
  const declared = arrow.declared?.problems ?? [];
  const note = declared.length > 0 ? ` (binding ${declared.join('; ')})` : '';
  const from =
    'outcome' in arrow.from
      ? `${arrow.from.stage}:${arrow.from.outcome}`
      : 'limit' in arrow.from
        ? `${arrow.from.stage}:limit(${arrow.from.limit})`
        : `${arrow.from.stage}:asks(${arrow.from.settled}${arrow.from.option === undefined ? '' : `: ${arrow.from.option}`})`;
  return `  ${from} -> ${arrow.to}${arrow.linked ? linkText(arrow.linked) : ''} [${state}]${note}`;
}

/** ` linked <kind> <holder>`, then the items it names and each input read from an entry. */
function linkText(link: PackGraphLink): string {
  const parts = [`linked ${link.kind} ${link.holder}`];
  if (link.items !== undefined) parts.push(`items ${link.items}`);
  for (const [target, pointer] of Object.entries(link.entries))
    parts.push(`${target} from entry ${pointer}`);
  return ` ${parts.join(', ')}`;
}

/** The groups the pack's document declares, and what is wrong with the document. */
export function groupLines(graph: PackGraph): string[] {
  const path = graph.document?.path ?? '';
  const lines: string[] = [];
  if (graph.groups.length > 0) {
    lines.push('', `Groups (${path}):`);
    for (const group of graph.groups) lines.push(`  ${group.name}: ${group.stages.join(', ')}`);
  }
  for (const problem of graph.document?.problems ?? [])
    lines.push('', `Document ${path}: ${problem}`);
  return lines;
}

/** What set a role's model, for a start by `rule`. */
const SET_BY: Record<ModelBindingLayer, (rule: StageRule) => string> = {
  'built-in': () => "Archon's default tiers",
  install: () => "the install's config",
  project: () => "the project's config",
  user: rule => `the AI settings of user ${rule.runAsUserId}`,
  run: rule => `the run config ${rule.configSource ?? ''}`,
};

/** One role's answer for a start by `rule`: what it runs on, and what set that. */
function roleText(
  { names, fallback, resolution }: StageRule['roles'][number],
  rule: StageRule
): string {
  const role = names.join(' or ');
  if ('problem' in resolution) return `${role}: ${resolution.problem}`;
  const { provider, model, uses, setBy } = resolution;
  const source = setBy === null ? 'the workflow itself' : SET_BY[setBy](rule);
  const through = names.includes(uses)
    ? names.length > 1
      ? ` through ${uses}`
      : ''
    : `, not set, falls back to ${fallback ?? uses}: it`;
  const other = names.includes(uses) || uses === fallback ? '' : ` through ${uses}`;
  return `${role}${through} runs on ${provider} ${model}${other}, set by ${source}`;
}

/**
 * The model each role runs on, by stage: one line for each distinct answer. A line names its
 * rules only when another rule that starts the stage has another answer.
 */
export function roleLines({ stages, rules }: PackGraph): string[] {
  const lines: string[] = [];
  const started = [...new Set(rules.map(rule => rule.starts))];
  for (const name of started) {
    const starting = rules.filter(rule => rule.starts === name);
    const answers = new Map<string, string[]>();
    for (const rule of starting)
      for (const text of [
        ...rule.roles.map(role => roleText(role, rule)),
        ...rule.problems.map(problem => `cannot be resolved: ${problem}`),
      ])
        answers.set(text, [...(answers.get(text) ?? []), rule.rule]);
    for (const [text, by] of answers)
      lines.push(
        `  ${name}: ${text}${by.length === starting.length ? '' : ` (rule ${by.join(', ')})`}`
      );
  }
  const unstarted = stages.filter(stage => stage.roles.length > 0 && !started.includes(stage.name));
  for (const { name, roles } of unstarted)
    lines.push(
      `  ${name}: no rule shown here starts it; it names ${roles.map(role => `${role.names.join(' or ')}${role.fallback === null ? '' : ` (else ${role.fallback})`}`).join(', ')}`
    );
  return lines.length === 0
    ? []
    : [
        '',
        'Models, for a start by a registered rule:',
        ...lines,
        '  A rule whose file does not read is not shown here: archon trigger check lists such files with their fix.',
      ];
}
