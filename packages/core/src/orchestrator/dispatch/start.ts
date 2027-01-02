import { formatDeprecationNotice } from '@archon/workflows/deprecation';
import type { RecordSurface } from '@archon/workflows/schemas/record-surface';
import type { WorkflowWithSource } from '@archon/workflows/schemas/workflow';
import { inspectStartCommand, type StartName } from '@archon/workflows/start-commands';
import {
  invokeOperation,
  type OperationOutcome,
  type RefusalOf,
  type ResultOf,
} from '../../operations/operation';
import { operatorOperations } from '../../operations/operator-operations';
import { choosesCheckout, type RunStarted } from '../../operations/run-start-operation';
import { resolveTargetProject } from '../../operations/run-target';
import { isNotBegunRefusal } from '../../operations/start-read-back';
import type { StartActor } from '../../operations/run-authorization';
import type { Conversation, HandleMessageContext, IPlatformAdapter } from '../../types';
import { toError } from '../../utils/error';
import { getLog } from '../agent-log';
import { chatWriters } from '../chat-writers';

/** The conversation a start is asked for in, and what the message that asks carries. */
interface StartingChat {
  readonly platform: IPlatformAdapter;
  readonly conversationId: string;
  readonly conversation: Conversation;
  readonly actor: StartActor;
  readonly options: Pick<
    HandleMessageContext,
    'operatorDeps' | 'onRunStarted' | 'pullRequest' | 'attachedFiles'
  >;
}

/** A workflow as discovery read it: what `sendRunStartNotices` reports about it. */
type NoticedWorkflow = Pick<WorkflowWithSource, 'workflow' | 'parseWarnings'>;

type RunStart = (typeof operatorOperations)['runStart'];

/**
 * Start a run for a conversation through the operator table's `runStart`: the one way a chat
 * message starts one, called by the assistant's `runStart` tool. It gives the run the files sent
 * with the message, fills in the conversation and its pull request, moves the conversation to the
 * run's project (but leaves one without a project as it is where runs get a worker conversation of
 * their own), and tells the conversation what it must know even when the reply that asked fails:
 * what the workflow warns of, and a start that waits. An admitted run is announced by its host.
 * The outcome is the caller's to report; a refusal is posted here only for a start that is
 * recorded and may still run. After any other refusal nothing will run, so the conversation goes
 * back to the project and checkout it had; so a conversation makes one start at a time.
 * `definitionOf` reads the named workflow for its notices, in the project the start names.
 */
export async function startInConversation(
  chat: StartingChat,
  raw: unknown,
  via: RecordSurface,
  definitionOf: (codebaseId: string, workflow: string) => Promise<NoticedWorkflow | undefined>
): Promise<OperationOutcome<ResultOf<RunStart>, RefusalOf<RunStart>>> {
  const { conversation, conversationId, actor, options } = chat;
  const { operatorDeps, pullRequest, onRunStarted, attachedFiles } = options;
  // A start may name another conversation; this one then neither moves nor hears of it.
  let here = false as boolean;
  let recorded = false as boolean;
  // The conversation as it was on another project, once this start has moved it.
  let left: Conversation | null = null;
  const goBack = async (): Promise<void> => {
    if (left === null) return;
    const { codebase_id, cwd, isolation_env_id } = left;
    await chatWriters.updateConversation(conversation.id, { codebase_id, cwd, isolation_env_id });
  };
  const outcome = await invokeOperation(
    operatorOperations.runStart,
    {
      ...operatorDeps,
      runStart: {
        ...operatorDeps.runStart,
        files: attachedFiles,
        // Called once the start is recorded: a failure after it leaves a start that may run.
        started: written => {
          recorded = true;
          return operatorDeps.runStart.started(written);
        },
      },
    },
    raw,
    actor,
    via,
    async input => {
      if (input.conversation !== undefined && input.conversation !== conversation.id) return input;
      here = true;
      const filled = {
        ...input,
        conversation: conversation.id,
        // A default, so a checkout the caller chose wins. `prepare` runs after the schema has
        // refused the two together, so filling it beside one would skip that rule.
        ...(pullRequest === undefined || input.pullRequest !== undefined || choosesCheckout(input)
          ? {}
          : { pullRequest }),
      };
      const target = await resolveTargetProject(operatorDeps.runTargets.codebases, input.project);
      // `runStart` gives the refusal, and the conversation stays where it is.
      if (!target.ok) return filled;
      const { codebaseId } = target.project;
      const definition = await definitionOf(codebaseId, input.workflow);
      if (definition !== undefined) await sendRunStartNotices(chat, definition);
      const before = await operatorDeps.runStart.conversations.getConversationById(conversation.id);
      // A run with a worker conversation never uses this one's checkout, so a conversation
      // without a project has no reason to take the run's.
      const staysWithoutProject =
        before?.codebase_id === null && chat.platform.prepareBackgroundConversation !== undefined;
      if (!staysWithoutProject) {
        // Before the start is recorded: the drain binds the run's checkout only while the
        // conversation is on this project (`bindConversationCheckout`). A conversation on another
        // project drops that project's checkout.
        await chatWriters.selectConversationProject(
          conversation.id,
          codebaseId,
          'keep-same-project'
        );
        if (before?.codebase_id !== codebaseId) left = before;
      }
      return { ...filled, project: codebaseId };
    }
  ).catch(async (error: unknown) => {
    if (!recorded) await goBack();
    throw error;
  });
  if (!outcome.ok) {
    const { refusal } = outcome;
    getLog().info({ conversationId, via, refusal: refusal.code }, 'orchestrator.run_start_refused');
    if (!isNotBegunRefusal(refusal)) await goBack();
    else if (here) await postNotice(chat, refusal.message);
    return outcome;
  }
  onRunStarted?.(outcome.result);
  const notice = here ? startNotice(outcome.result) : undefined;
  if (notice !== undefined) await postNotice(chat, notice);
  return outcome;
}

/**
 * Tell the conversation what its workflow's definition warns of: the keys the engine dropped
 * from its YAML (#2213), and that it is deprecated (#2781). A copied override of a bundled
 * workflow drops the marker and the notice with it. Sent before the run starts, apart from its
 * output.
 */
async function sendRunStartNotices(
  chat: Pick<StartingChat, 'platform' | 'conversationId'>,
  { workflow, parseWarnings }: NoticedWorkflow
): Promise<void> {
  if (parseWarnings && parseWarnings.length > 0) {
    const lines = parseWarnings.map(w => `- ${w}`).join('\n');
    await postNotice(chat, `⚠️ \`${workflow.name}\` declares keys the engine ignores:\n${lines}`);
  }
  const deprecationNotice = formatDeprecationNotice(workflow);
  if (deprecationNotice) await postNotice(chat, deprecationNotice);
}

/**
 * Post a notice about a start as a message of its own, as its host announces a run: the category
 * keeps it apart from the text of a reply that is still being written. One that cannot be sent is
 * logged, never thrown: the start goes on, and a tool call reported as failed for a start that
 * exists would have the assistant start it twice.
 */
async function postNotice(
  { platform, conversationId }: Pick<StartingChat, 'platform' | 'conversationId'>,
  text: string
): Promise<void> {
  try {
    await platform.sendMessage(conversationId, text, {
      category: 'workflow_dispatch_status',
      segment: 'new',
    });
  } catch (error) {
    getLog().warn({ err: toError(error), conversationId }, 'orchestrator.start_notice_failed');
  }
}

const inspectIt = (start: StartName): string => `Inspect it: \`${inspectStartCommand(start)}\``;

/**
 * What the conversation is told of a start its host did not admit at once: what a queued
 * start waits behind, or that no host has prepared it yet (a hold keeps it, or no host is
 * running), with the command that says which, as `archon workflow run` prints.
 */
function startNotice(started: RunStarted): string | undefined {
  const { workflowName } = started;
  if (started.status === 'pending')
    return (
      `⏳ The start of **${workflowName}** is recorded, but no host has prepared it yet: a hold ` +
      'may keep it, or no host is running. It starts once one prepares it. ' +
      inspectIt(started)
    );
  if (started.status !== 'queued') return undefined;
  const disposition = started.start.bindings[0]?.disposition;
  const behind =
    disposition?.status !== 'queued'
      ? 'the runs holding its slot'
      : disposition.blocker.kind === 'run'
        ? `run \`${disposition.blocker.id}\``
        : `queued start \`${disposition.blocker.id}\``;
  return `⏳ **${workflowName}** is queued as run \`${String(started.runId)}\` behind ${behind}; it starts when that ends.`;
}
