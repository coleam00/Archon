/**
 * How a run's pause is answered: the one owner of the answer text every surface prints
 * for an attention wait (run detail, notices, the attention list, the chat
 * prompt, the item tracker, chat plugins). Every pause is answered by its ref,
 * `<runId>:<occurrence>` of the run that holds it (a sub-run's or fan-out child's own id),
 * with exactly the choices the pause accepts, and its full question and every choice are
 * listed by `workflow attention <runId>` of that run. A question with a deadline also says when
 * its run goes on without an answer, and one that names files lists them first, each with the
 * command that reads it. A surface adds headings and markup; it
 * never builds an answer command, a choice list or that pointer itself.
 */
import { shellWord } from '@archon/paths/shell-word';
import { oneLine } from './one-line';
import { CLI_WORKFLOW_SURFACE, spellWorkflowCommand, type WorkflowCommandSurface } from './deps';
import type { RunAttentionQueueItem } from './attention-queue';
import type { QuestionArtifact } from './schemas/artifact-pointer';
import { describeAttentionRecommendation, type RunAttention } from './schemas/run-attention';
import {
  EXPIRED_ATTENTION_DECISION,
  OTHER_ATTENTION_OPTION,
  type AttentionOption,
} from './schemas/wait-node';

/**
 * A pause that takes an answer: an attention wait with its form and options. A
 * `RunAttention` of kind `attention` is one.
 */
export type AnswerablePause = Pick<
  Extract<RunAttention, { kind: 'attention' }>,
  | 'kind'
  | 'runId'
  | 'occurrence'
  | 'ref'
  | 'form'
  | 'options'
  | 'other'
  | 'recommendation'
  | 'artifacts'
  | 'deadline'
>;

/** The pause a paused run's queue item holds, for a surface that reads the queue. */
export function queueItemPause(
  item: Extract<RunAttentionQueueItem, { kind: 'ask' }>
): AnswerablePause {
  return {
    kind: 'attention',
    runId: item.run.id,
    occurrence: item.run.occurrence,
    ref: item.ref,
    form: item.form,
    options: item.options,
    ...(item.other === true ? { other: true } : {}),
    ...(item.recommendation !== undefined ? { recommendation: item.recommendation } : {}),
    ...(item.artifacts !== undefined ? { artifacts: item.artifacts } : {}),
    ...(item.deadline !== undefined ? { deadline: item.deadline } : {}),
  };
}

/** One way to answer a pause: what it is, what choosing it does, and its command. */
export interface PauseAnswerChoice {
  label: string;
  does?: string;
  /** The command, unspelled (`answer --ref ...`) or spelled for a surface. */
  command: string;
}

/** Text on one line, so one choice stays one line. */

const optionName = (option: { id: string; label?: string }): string =>
  option.label === undefined ? option.id : `${option.label} (${option.id})`;

const optionDoes = (option: AttentionOption): string | undefined =>
  option.does === undefined ? undefined : oneLine(option.does);

const withDoes = (choice: PauseAnswerChoice, does: string | undefined): PauseAnswerChoice =>
  does === undefined ? choice : { ...choice, does };

/**
 * Every way to answer `pause`, unspelled: what its form accepts. Text for a message, one
 * option for approval and select, one or more for multi_select (one command per option,
 * each naming it first); the reserved `other` option needs text, and an approval or select
 * wait's recommendation can be accepted as it is.
 */
export function pauseAnswerChoices(pause: AnswerablePause): PauseAnswerChoice[] {
  const answer = (rest: string): string => `answer --ref ${pause.ref} ${rest}`;
  const recommended: PauseAnswerChoice[] =
    pause.recommendation === undefined
      ? []
      : [
          {
            label: 'Accept the recommendation',
            does: oneLine(describeAttentionRecommendation(pause.recommendation)),
            command: answer('--recommended [--text <why>]'),
          },
        ];
  const other = (option: AttentionOption): boolean =>
    pause.other === true && option.id === OTHER_ATTENTION_OPTION.id;
  const optionChoice = (option: AttentionOption, more: string): PauseAnswerChoice =>
    withDoes(
      {
        label: optionName(option),
        command: answer(
          `--choose ${option.id}${more} ${other(option) ? '--text <text>' : '[--text <text>]'}`
        ),
      },
      optionDoes(option)
    );
  switch (pause.form) {
    case 'message':
      return [{ label: 'Answer', command: answer('--text <your answer>') }];
    case 'approval':
    case 'select':
      return [...recommended, ...pause.options.map(option => optionChoice(option, ''))];
    case 'multi_select':
      // One complete command per option, so each line stays short and whole.
      return pause.options.map(option => optionChoice(option, ' [--choose <id>]…'));
  }
}

/** Every way to answer `pause`, with each command spelled for `surface`. */
export function pauseAnswerCommands(
  surface: WorkflowCommandSurface,
  pause: AnswerablePause
): PauseAnswerChoice[] {
  return pauseAnswerChoices(pause).map(choice => ({
    ...choice,
    command: spellWorkflowCommand(surface, choice.command),
  }));
}

/**
 * How to answer a pause from one surface: the answer command by its ref, the command that
 * lists the full question and every choice, and each choice with its whole command. A
 * surface that cannot show every choice shows `command` and `see` and summarises the rest.
 * `artifacts` holds a line for each file the question names (`questionArtifactLines`).
 */
export interface PauseAnswer {
  command: string;
  see: string;
  choices: PauseAnswerChoice[];
  artifacts?: string[];
}

const UNAVAILABLE_TEXT: Record<NonNullable<QuestionArtifact['unavailable']>, string> = {
  missing: 'missing when the run paused',
  empty: 'empty when the run paused',
  unreadable: 'not a readable file when the run paused',
};

/**
 * One line for each file a question names: the command that prints it, or why there was
 * nothing to read. Always spelled for the CLI, because chat has no command that reads a file.
 */
export function questionArtifactLines(artifacts: readonly QuestionArtifact[]): string[] {
  return artifacts.map(({ run_id, path, unavailable }) => {
    const read =
      unavailable === undefined
        ? `\`${spellWorkflowCommand(CLI_WORKFLOW_SURFACE, `artifacts ${run_id} ${shellWord(path)}`)}\``
        : UNAVAILABLE_TEXT[unavailable];
    return `Read ${oneLine(path)}: ${read}`;
  });
}

/** How to answer `pause`, every command spelled for `surface`. */
export function pauseAnswer(surface: WorkflowCommandSurface, pause: AnswerablePause): PauseAnswer {
  return {
    command: spellWorkflowCommand(surface, `answer --ref ${pause.ref}`),
    see: spellWorkflowCommand(surface, `attention ${pause.runId}`),
    choices: pauseAnswerCommands(surface, pause),
    ...(pause.artifacts !== undefined ? { artifacts: questionArtifactLines(pause.artifacts) } : {}),
  };
}

/**
 * Every way to answer `pause` as text lines, commands spelled for `surface`: what a choice
 * does on a line of its own, then its command, indented under it. A description has no
 * length bound and a surface may cut a long line, so a command never shares one. The files
 * the question names come first, since they are read before choosing. A question
 * with a deadline ends with when its run goes on by itself.
 */
export function pauseAnswerLines(
  surface: WorkflowCommandSurface,
  pause: AnswerablePause
): string[] {
  const choices = pauseAnswerCommands(surface, pause).flatMap(({ label, does, command }) =>
    does === undefined ? [`${label}: \`${command}\``] : [`${label}: ${does}`, `  \`${command}\``]
  );
  const lines = [...questionArtifactLines(pause.artifacts ?? []), ...choices];
  if (pause.deadline === undefined) return lines;
  return [
    ...lines,
    `If nobody answers by ${pause.deadline}, the run goes on as \`${EXPIRED_ATTENTION_DECISION}\`.`,
  ];
}
