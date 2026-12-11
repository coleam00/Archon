/**
 * How a run's pause is answered: the one owner of the answer text every surface prints
 * for a gate or an attention wait (run detail, notices, the attention list, the chat
 * prompt, the item tracker, chat plugins). Every pause is answered by its ref,
 * `<runId>:<occurrence>` of the run that holds it (a sub-run's or fan-out child's own id),
 * with exactly the choices the pause accepts. A surface adds headings and markup; it never
 * builds an answer command or a choice list itself.
 */
import { spellWorkflowCommand, type WorkflowCommandSurface } from './deps';
import { runItemRef } from './run-queue-items';
import type { RunAttentionQueueItem } from './attention-queue';
import { legacyOccurrenceStep } from './schemas/pause-occurrence';
import { describeAttentionRecommendation, type RunAttention } from './schemas/run-attention';
import { OTHER_ATTENTION_OPTION, type AttentionOption } from './schemas/wait-node';

type GateAttention = Extract<RunAttention, { kind: 'awaiting_response' }>;
type WaitAttention = Extract<RunAttention, { kind: 'attention' }>;

/**
 * A pause that takes an answer: a gate with the decisions it accepts, or an attention wait
 * with its form and options. A `RunAttention` of either kind is one.
 */
export type AnswerablePause =
  | Pick<GateAttention, 'kind' | 'runId' | 'occurrence' | 'decisions'>
  | Pick<
      WaitAttention,
      'kind' | 'runId' | 'occurrence' | 'form' | 'options' | 'other' | 'recommendation'
    >;

/** The pause a paused run's queue item holds, for a surface that reads the queue. */
export function queueItemPause(
  item: Extract<RunAttentionQueueItem, { kind: 'attention' | 'awaiting_response' }>
): AnswerablePause {
  const { id: runId, occurrence } = item.run;
  return item.kind === 'awaiting_response'
    ? { kind: item.kind, runId, occurrence, decisions: item.decisions }
    : {
        kind: item.kind,
        runId,
        occurrence,
        form: item.form,
        options: item.options,
        ...(item.other === true ? { other: true } : {}),
        ...(item.recommendation !== undefined ? { recommendation: item.recommendation } : {}),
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
const oneLine = (text: string): string => text.split(/\s+/u).join(' ').trim();

const optionName = (option: { id: string; label?: string }): string =>
  option.label === undefined ? option.id : `${option.label} (${option.id})`;

const optionDoes = (option: AttentionOption): string | undefined =>
  option.does === undefined ? undefined : oneLine(option.does);

const withDoes = (choice: PauseAnswerChoice, does: string | undefined): PauseAnswerChoice =>
  does === undefined ? choice : { ...choice, does };

/**
 * Every way to answer `pause`, unspelled. A gate takes one of its accepted decisions. A
 * wait takes what its form accepts: text for a message, one option for approval and
 * select, one or more for multi_select; the reserved `other` option needs text, and a
 * recommendation can be accepted as it is. A wait paused before answers existed (a legacy
 * occurrence) takes no answer; it resumes.
 */
export function pauseAnswerChoices(pause: AnswerablePause): PauseAnswerChoice[] {
  const ref = runItemRef(pause.runId, pause.occurrence);
  const answer = (rest: string): string => `answer --ref ${ref} ${rest}`;
  if (pause.kind === 'awaiting_response')
    return pause.decisions.map(decision => ({
      label: optionName(decision),
      command: answer(`--choose ${decision.id} [--text <text>]`),
    }));
  if (legacyOccurrenceStep(pause.occurrence) !== undefined)
    return [{ label: 'When it is done, resume', command: `resume ${pause.runId}` }];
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
  switch (pause.form) {
    case 'message':
      return [{ label: 'Answer', command: answer('--text <your answer>') }];
    case 'approval':
    case 'select':
      return [
        ...recommended,
        ...pause.options.map(option =>
          withDoes(
            {
              label: optionName(option),
              command: answer(
                `--choose ${option.id} ${other(option) ? '--text <text>' : '[--text <text>]'}`
              ),
            },
            optionDoes(option)
          )
        ),
      ];
    case 'multi_select':
      return [
        ...recommended,
        {
          label: 'Choose one or more',
          does: pause.options
            .map(option => {
              const does = optionDoes(option);
              const name = optionName(option);
              const named = does === undefined ? name : `${name}: ${does}`;
              return other(option) ? `${named} (needs --text)` : named;
            })
            .join('; '),
          command: answer('--choose <id> [--choose <id>]… [--text <text>]'),
        },
      ];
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

/** Every way to answer `pause` as one text line each, commands spelled for `surface`. */
export function pauseAnswerLines(
  surface: WorkflowCommandSurface,
  pause: AnswerablePause
): string[] {
  return pauseAnswerCommands(surface, pause).map(
    ({ label, does, command }) => `${label}: ${does === undefined ? '' : `${does} `}\`${command}\``
  );
}
