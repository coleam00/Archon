import type { Run } from '../primitives/run';

type RunStep = NonNullable<Run['progress']>['steps'][number];

/**
 * `provider/model` as the step's start recorded it, or the provider alone when it left the
 * model to the provider's default; null for a step that ran no model.
 */
export function stepModel({ provider, model }: RunStep): string | null {
  const parts = [provider, model].filter((part): part is string => part !== undefined);
  return parts.length > 0 ? parts.join('/') : null;
}

/** The step's model with the tier it resolved from and its effort, when it recorded them. */
export function stepModelDetail(step: RunStep): string | null {
  const model = stepModel(step);
  if (model === null) return null;
  const tier = step.tier !== undefined ? ` ← ${step.tier}` : '';
  const effort = step.effort !== undefined ? ` · ${step.effort} effort` : '';
  return `${model}${tier}${effort}`;
}

/** Each distinct model the running steps use, in step order. */
export function runningModels(steps: readonly RunStep[]): string[] {
  const models = steps.flatMap(step => {
    const model = step.state === 'running' ? stepModel(step) : null;
    return model !== null ? [model] : [];
  });
  return [...new Set(models)];
}
