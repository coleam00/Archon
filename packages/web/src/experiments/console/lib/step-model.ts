import type { StepBinding } from '../primitives/node-execution';
import type { Run } from '../primitives/run';

export type RunStep = NonNullable<Run['progress']>['steps'][number];
/** What names a step's model, on a run list's step and on the run page's alike. */
type StepModel = Partial<Pick<StepBinding, 'provider' | 'model' | 'tier' | 'effort'>>;

/**
 * `provider/model` as the step's start recorded it, or the provider alone when it left the
 * model to the provider's default; null for a step that ran no model.
 */
export function stepModel({ provider, model }: StepModel): string | null {
  const parts = [provider, model].filter((part): part is string => part !== undefined);
  return parts.length > 0 ? parts.join('/') : null;
}

/**
 * The short name a run list shows for a step's model: the model as recorded, or the
 * provider when the step left the model to the provider's default. Never parsed.
 */
export function stepModelName({ provider, model }: RunStep): string | null {
  return model ?? provider ?? null;
}

/** The step's model with the tier it resolved from and its effort, when it recorded them. */
export function stepModelDetail(step: StepModel): string | null {
  const model = stepModel(step);
  if (model === null) return null;
  const tier = step.tier !== undefined ? ` ← ${step.tier}` : '';
  const effort = step.effort !== undefined ? ` · ${step.effort} effort` : '';
  return `${model}${tier}${effort}`;
}

/**
 * What a step ran on, as a step list labels it: the short model name with its tier, or
 * `command` for a shell command; null for a step that recorded neither.
 */
export function stepModelLabel(step: RunStep): string | null {
  const name = stepModelName(step);
  if (name !== null) return step.tier !== undefined ? `${name} ← ${step.tier}` : name;
  return step.command === true ? 'command' : null;
}

export interface RunningModel {
  /** `provider/model`: two providers serving a model of the same name stay two models. */
  key: string;
  name: string;
  detail: string;
}

/** Each distinct model the running steps use, in step order. */
export function runningModels(steps: readonly RunStep[]): RunningModel[] {
  const models = new Map<string, RunningModel>();
  for (const step of steps) {
    const key = step.state === 'running' ? stepModel(step) : null;
    if (key === null || models.has(key)) continue;
    models.set(key, {
      key,
      name: stepModelName(step) ?? key,
      detail: stepModelDetail(step) ?? key,
    });
  }
  return [...models.values()];
}

/** Whether the run is working and every step it is working on is a shell command. */
export function runsOnlyCommands(steps: readonly RunStep[]): boolean {
  const running = steps.filter(step => step.state === 'running');
  return running.length > 0 && running.every(step => step.command === true);
}
