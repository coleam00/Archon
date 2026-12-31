import type {
  HookCallback,
  HookCallbackMatcher,
  PostToolUseHookInput,
  StopHookInput,
} from '@anthropic-ai/claude-agent-sdk';
import { createLogger } from '@archon/paths';
import type { MessageChunk } from '../types';

/** Lazy-initialized logger (deferred so test mocks can intercept createLogger) */
let cachedLog: ReturnType<typeof createLogger> | undefined;
function getLog(): ReturnType<typeof createLogger> {
  if (!cachedLog) cachedLog = createLogger('provider.claude');
  return cachedLog;
}

type SubtaskChunk = Extract<MessageChunk, { type: 'subtask' }>;

interface OpenSubtask extends Pick<SubtaskChunk, 'taskType' | 'description'> {
  openedAt: number;
}

/** The subtasks the stream reports open, and a wait for its next report. */
export class OpenSubtasks {
  private readonly open = new Map<string, OpenSubtask>();
  private waiters: (() => void)[] = [];

  get size(): number {
    return this.open.size;
  }

  entries(): [taskId: string, subtask: OpenSubtask][] {
    return [...this.open];
  }

  track({ taskId, status, taskType, description }: SubtaskChunk): void {
    const known = this.open.get(taskId);
    if (status !== 'started' && status !== 'running') {
      this.open.delete(taskId);
    } else if (known) {
      // A progress event names no type; it must not turn a shell into an unknown task.
      known.taskType ??= taskType;
      known.description ??= description;
    } else {
      this.open.set(taskId, { taskType, description, openedAt: Date.now() });
    }
    for (const release of this.waiters.splice(0)) release();
  }

  /** Whether shell commands are all that is open. A task of unknown type is not one. */
  onlyShells(): boolean {
    return (
      this.open.size > 0 && [...this.open.values()].every(task => task.taskType === 'local_bash')
    );
  }

  /** Resolves at the next subtask event, after `limitMs`, or when `signal` aborts. */
  changed(signal: AbortSignal, limitMs?: number): Promise<void> {
    if (signal.aborted) return Promise.resolve();
    return new Promise(resolve => {
      const release = (): void => {
        clearTimeout(timer);
        signal.removeEventListener('abort', release);
        this.waiters = this.waiters.filter(waiter => waiter !== release);
        resolve();
      };
      const timer = limitMs === undefined ? undefined : setTimeout(release, limitMs);
      this.waiters.push(release);
      signal.addEventListener('abort', release, { once: true });
    });
  }
}

// Long enough for any helper. A shorter timeout ends the turn while helpers still run,
// and the CLI's default hook timeout is minutes. A helper that dies without a
// notification is bounded by the node's idle watchdog, not by this timeout.
const HOLD_TIMEOUT_SECONDS = 24 * 60 * 60;

const FIRST_QUESTION_MS = 5 * 60_000;

const FINISHED_WORK_TEXT =
  "The background work you started has finished, but its results have not reached this conversation yet. They arrive after your next tool call. Before you give your result, make one tool call that reads that work's output, such as reading a helper's output file. Then finish your task and give your result. A result you give replaces any earlier one.";

function questionText(subtasks: OpenSubtasks, structuredOutput: boolean): string {
  const commands = subtasks.entries().map(([taskId, { description, openedAt }]) => {
    const minutes = Math.floor((Date.now() - openedAt) / 60_000);
    const age =
      minutes < 1 ? 'less than a minute' : `${String(minutes)} minute${minutes === 1 ? '' : 's'}`;
    return `- ${taskId}${description ? ` (${description})` : ''}: open for ${age}`;
  });
  return [
    'You ended your turn, but these shell commands you started are still running:',
    ...commands,
    'Archon does not stop them, and this node does not end while they run.',
    'If you do not need a command, or it hangs, stop it, for example with TaskStop or by ending its process.',
    'If you need the output of a command, say so and end your turn again.',
    structuredOutput
      ? 'You will hear that a command has ended at the latest when none is open any more.'
      : 'You will hear when a command ends.',
    // The question asks for one more reply, and the engine takes the last one as the result.
    "The last answer you give becomes this node's result and replaces any earlier one, even if it is only a short reply. When you are done, give your full answer again.",
  ].join('\n');
}

/** What the question to a finished agent is made from, and how it reaches the agent. */
export interface FinishedAgent {
  subtasks: OpenSubtasks;
  /** Writes a user message to the live session's input. */
  send: (text: string) => void;
  /** Tests shorten the wait. */
  firstQuestionMs?: number;
}

/**
 * When a finished agent is asked about the shell commands it left open, and with what text.
 * Archon cannot tell a hung command from a slow one, so the agent decides; helpers are
 * waited for without a question. The returned function waits until a question is due, and
 * resolves without one when all work has closed or `signal` aborts.
 */
function openShellQuestions(
  { subtasks, firstQuestionMs = FIRST_QUESTION_MS }: FinishedAgent,
  structuredOutput: boolean
): (signal: AbortSignal) => Promise<string | undefined> {
  // Doubles after each question, so an agent that keeps waiting is asked ever less often
  // and stays below Claude Code's cap of 8 consecutive `block` decisions.
  let gapMs = firstQuestionMs;
  const askedAbout = new Set<string>();

  /** False when all work has closed or `signal` aborts before a question is due. */
  async function questionDue(signal: AbortSignal): Promise<boolean> {
    let deadline: number | undefined;
    while (subtasks.size > 0 && !signal.aborted) {
      if (!subtasks.onlyShells()) {
        deadline = undefined;
        await subtasks.changed(signal);
        continue;
      }
      if (deadline === undefined) {
        if (subtasks.entries().some(([taskId]) => !askedAbout.has(taskId))) gapMs = firstQuestionMs;
        deadline = Date.now() + gapMs;
      }
      const leftMs = deadline - Date.now();
      if (leftMs <= 0) return true;
      await subtasks.changed(signal, leftMs);
    }
    return false;
  }

  return async signal => {
    if (!(await questionDue(signal))) return undefined;
    getLog().info({ openCommands: subtasks.size, waitedMs: gapMs }, 'claude.open_shell_question');
    for (const [taskId] of subtasks.entries()) askedAbout.add(taskId);
    gapMs *= 2;
    return questionText(subtasks, structuredOutput);
  };
}

/**
 * For a node without structured output: asks an agent whose session is idle about the shell
 * commands it left open. The turn end itself is not held, because Claude Code wakes the
 * agent for a finished command or a Monitor event only from an idle session. Whatever wakes
 * the agent ends the wait, and its next idle starts a new one.
 */
export function askWhileIdle(agent: FinishedAgent): {
  onSessionState: (state: string | undefined) => void;
  stop: () => void;
} {
  const nextQuestion = openShellQuestions(agent, false);
  let wait: AbortController | undefined;
  const stop = (): void => {
    wait?.abort();
  };
  return {
    onSessionState(state): void {
      stop();
      if (state !== 'idle') return;
      wait = new AbortController();
      void nextQuestion(wait.signal).then(question => {
        if (question !== undefined) agent.send(question);
      });
    },
    stop,
  };
}

/**
 * For a node with structured output: holds the main agent's turn end while background work
 * it started is open. Claude Code asks for the structured result whenever a turn ends,
 * including a turn that ends only to wait for background helpers, and an agent that answers
 * then gives a result its helpers' work never reaches (#5923). The agent sees the CLI's
 * request for the result only after the hold. The release asks for a tool call before the
 * result: Claude Code attaches the helpers' queued task notifications only after a tool
 * result, and its own enforcement asks for the result in the same block, so an agent that
 * answers first answers without them (#7401).
 *
 * The question about open shell commands has two routes, because neither reaches the agent
 * after both endings:
 * - After an accepted StructuredOutput call, Claude Code reports the result and goes idle
 *   without reading a `block` reason, so the question goes to the session's input.
 * - After a turn that ended in text, `block` sends the agent back at once. A message on
 *   the input would be read only after the CLI has asked for the structured result.
 *
 * The hold never refuses a StructuredOutput call: Claude Code counts every call toward its
 * structured-output retry limit, refused or not, and ends the query with
 * `error_max_structured_output_retries` after the fifth with none accepted.
 */
export function holdTurnEnd(agent: FinishedAgent): {
  PostToolUse: HookCallbackMatcher[];
  Stop: HookCallbackMatcher[];
} {
  const { subtasks, send } = agent;
  const nextQuestion = openShellQuestions(agent, true);
  let answered = false;

  const noteAnswer = (input: PostToolUseHookInput): Promise<{ continue: true }> => {
    if (input.agent_id === undefined) answered = true;
    return Promise.resolve({ continue: true });
  };

  const hold = async (
    input: StopHookInput,
    _toolUseId: string | undefined,
    { signal }: { signal: AbortSignal }
  ): Promise<Awaited<ReturnType<HookCallback>>> => {
    // A helper's own turn end carries its agent_id; only the main agent is held.
    if (input.agent_id !== undefined) return { continue: true };
    const endedInAnswer = answered;
    answered = false;
    if (subtasks.size === 0) return { continue: true };
    getLog().info({ openSubtasks: subtasks.size }, 'claude.turn_end_held');
    const question = await nextQuestion(signal);
    if (signal.aborted) return { continue: true };
    if (question === undefined) return { decision: 'block', reason: FINISHED_WORK_TEXT };
    if (!endedInAnswer) return { decision: 'block', reason: question };
    send(question);
    return { continue: true };
  };

  return {
    PostToolUse: [{ matcher: 'StructuredOutput', hooks: [noteAnswer as HookCallback] }],
    Stop: [{ timeout: HOLD_TIMEOUT_SECONDS, hooks: [hold as HookCallback] }],
  };
}
