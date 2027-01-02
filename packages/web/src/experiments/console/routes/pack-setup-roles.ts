/**
 * The setup page's words for the model each role of a stage runs on, from the pack graph's
 * `rules`. The engine resolves; this only groups and words what it answered.
 */
import type { PackGraph } from '../skills/items';

type Rule = PackGraph['rules'][number];
type ResolvedRole = Rule['roles'][number];
type Layer = NonNullable<Extract<ResolvedRole['resolution'], { provider: string }>['setBy']>;

const SET_BY: Record<Layer, (rule: Rule) => string> = {
  'built-in': () => "Archon's default tiers",
  install: () => "the install's config",
  project: () => "the project's config",
  user: rule => `the AI settings of user ${rule.runAsUserId}`,
  run: rule => `the run config ${rule.configSource ?? ''}`,
};

function roleAnswer({ fallback, names, resolution }: ResolvedRole, rule: Rule): string {
  const role = names.join(' or ');
  if ('problem' in resolution) return `${role}: ${resolution.problem}`;
  const { provider, model, uses, setBy } = resolution;
  const runs = `${provider} ${model}, set by ${setBy === null ? 'the workflow itself' : SET_BY[setBy](rule)}`;
  if (names.includes(uses)) return `${role}: ${runs}${names.length > 1 ? ` as ${uses}` : ''}`;
  const tier = uses === fallback ? uses : `${fallback ?? ''}, through ${uses}`;
  return `${role}: not set, so ${tier}: ${runs}`;
}

/** One stage with its distinct answers, or only the roles it names when no rule starts it. */
export interface StageModels {
  stage: string;
  /** `rules` names who gets the answer, and is empty when every rule of the stage does. */
  answers: { text: string; problem: boolean; rules: string[] }[];
  /** Set when no rule the read holds starts the stage. */
  unstarted: string | null;
}

export function stageModels({ stages, rules }: Pick<PackGraph, 'stages' | 'rules'>): StageModels[] {
  return stages.flatMap((stage): StageModels[] => {
    const starting = rules.filter(rule => rule.starts === stage.name);
    if (starting.length === 0) {
      if (!stage.inFlow || stage.roles.length === 0) return [];
      const named = stage.roles.map(
        ({ names, fallback }) =>
          `${names.join(' or ')}${fallback === null ? '' : ` (else ${fallback})`}`
      );
      return [{ stage: stage.workflow, answers: [], unstarted: named.join(', ') }];
    }
    const answers = new Map<string, { problem: boolean; rules: string[] }>();
    const add = (text: string, problem: boolean, rule: string): void => {
      const known = answers.get(text);
      if (known) known.rules.push(rule);
      else answers.set(text, { problem, rules: [rule] });
    };
    for (const rule of starting) {
      for (const role of rule.roles)
        add(roleAnswer(role, rule), 'problem' in role.resolution, rule.rule);
      for (const problem of rule.problems) add(problem, true, rule.rule);
    }
    if (answers.size === 0) return [];
    return [
      {
        stage: stage.workflow,
        answers: [...answers].map(([text, { problem, rules: by }]) => ({
          text,
          problem,
          rules: by.length === starting.length ? [] : by,
        })),
        unstarted: null,
      },
    ];
  });
}
