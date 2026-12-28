/**
 * The one question `archon setup` asks before an answer replaces a saved value: it lists
 * every answer that clashes with the target env file and turns the choice into the merge's
 * decision.
 */
import { isCancel, multiselect } from '@clack/prompts';
import {
  type AnswerConflict,
  conflictingAnswers,
  envAnswers,
  type SavedValuesDecision,
} from './setup-env';
import { cancelSetup, type SetupConfig, type SetupTarget } from './setup-shared';

/** Key names only: the values are secrets. */
function conflictHint({ replaces, removes }: AnswerConflict): string {
  return [
    ...(replaces.length > 0 ? [`replaces ${replaces.join(', ')}`] : []),
    ...(removes.length > 0 ? [`removes ${removes.join(', ')}`] : []),
  ].join('; ');
}

/**
 * Ask which clashing answers replace the saved values. `agreedKeys` are saved keys the
 * operator already agreed to drop, so they are not asked about again.
 */
export async function settleSavedAnswers(
  config: SetupConfig,
  { saved, targetEnvPath }: Pick<SetupTarget, 'saved' | 'targetEnvPath'>,
  agreedKeys: readonly string[]
): Promise<SavedValuesDecision> {
  const agreed = new Set(agreedKeys);
  const undecided = Object.fromEntries(Object.entries(saved).filter(([key]) => !agreed.has(key)));
  const conflicts = conflictingAnswers(envAnswers(config, undecided), undecided);
  const replaceKeys = [...agreedKeys];
  const omitKeys: string[] = [];
  // Setup also writes this choice to config.yaml, which outranks the env value, so keeping
  // the saved one would have no effect.
  if (config.ai.defaultAssistant !== undefined) replaceKeys.push('DEFAULT_AI_ASSISTANT');

  if (conflicts.length > 0) {
    const accepted = await multiselect({
      message: `${targetEnvPath} already has different values for these. Which should setup replace? The ones you leave out keep their saved value. A backup is saved.`,
      options: conflicts.map(conflict => ({
        value: conflict.answer.label,
        label: conflict.answer.label,
        hint: conflictHint(conflict),
      })),
      initialValues: conflicts.map(conflict => conflict.answer.label),
      required: false,
    });
    if (isCancel(accepted)) cancelSetup();
    for (const { answer } of conflicts) {
      if (accepted.includes(answer.label)) {
        replaceKeys.push(...answer.entries.map(([key]) => key), ...answer.exclusive);
      } else {
        omitKeys.push(...answer.exclusive);
      }
    }
  }
  return { replaceKeys, omitKeys };
}
