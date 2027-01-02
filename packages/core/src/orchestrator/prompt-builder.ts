/**
 * Orchestrator prompt builder
 * Constructs the system prompt for the orchestrator agent with all
 * registered projects and available workflows.
 */
import { CHAT_PROJECT_ID_ARG } from '@archon/paths/workflow-scope';

import { operatorDeclarations } from '../operations/operator-declarations';
import { roleAdmits } from '../operations/operation';
import { ADMIN_GRANT } from '../operations/run-authorization';
import type { z } from 'zod';
import type { addProjectInputSchema } from '../operations/project-operations';
import type { RunStartInput } from '../operations/run-start-operation';
import { resolveProjectAssistant } from '../config/project-assistant';
import type { Codebase, Conversation } from '../types';
import { defaultCwdProblem } from '../utils/codebase-path';
import type { WorkflowDefinition } from '@archon/workflows/schemas/workflow';
import type { NotStartableWorkflow } from '@archon/workflows/schemas/validation-result';
import { getItemCommand } from '@archon/workflows/item-get-command';
import { isIncludeOnly } from '@archon/workflows/workflow-inputs';
import { LIVE_WORKFLOW_STATUSES } from '@archon/workflows/schemas/workflow-run';
import { pauseAnswerLines, queueItemPause } from '@archon/workflows/pause-answer';
import {
  CLI_WORKFLOW_SURFACE,
  spellRunCommand,
  type WorkflowCommandSurface,
} from '@archon/workflows/deps';
import type { WorkflowRun } from '@archon/workflows/schemas/workflow-run';
import type { RunNeeds } from '@archon/workflows/run-needs';
import { runNeedLines } from '@archon/workflows/run-needs-text';
import { readChildBlock } from '@archon/workflows/schemas/child-block';
import { runStopRequest } from '@archon/workflows/schemas/run-stop-request';
import { getArchonWorkspacesPath } from '@archon/paths';
import { maskRemoteCredentials } from '@archon/paths/git-remote';

type PromptWorkflow = Pick<WorkflowDefinition, 'name' | 'description' | 'deprecated' | 'inputs'> & {
  readonly nodes: readonly unknown[];
};

/** What the assistant is told about the workflows of its project, or of the install without one. */
export interface PromptWorkflows {
  readonly workflows: readonly PromptWorkflow[];
  readonly notStartable: readonly NotStartableWorkflow[];
  /** Why the project's files cannot be read. */
  readonly problem?: string;
}

/**
 * Format a single project for the orchestrator prompt.
 *
 * Only the scoped project passes a resolved assistant. Resolving an unpinned
 * project loads its repo config, and an unrelated project's invalid config
 * must not fail every chat turn, so other projects show only a stored pin.
 */
export function formatProjectSection(
  codebase: Codebase,
  assistant: string | null | undefined = codebase.ai_assistant_type
): string {
  let section = `### ${codebase.name}\n`;
  if (codebase.repository_url) {
    section += `- Repository: ${maskRemoteCredentials(codebase.repository_url)}\n`;
  }
  // A relative stored path would read as a directory under wherever the agent runs.
  const problem = defaultCwdProblem(codebase.default_cwd, codebase.name);
  section += problem ? `- ${problem.message}\n` : `- Directory: ${codebase.default_cwd}\n`;
  if (assistant) section += `- AI Provider: ${assistant}\n`;
  return section;
}

function formatInputs(inputs: PromptWorkflow['inputs']): string {
  const entries = Object.entries(inputs ?? {});
  if (entries.length === 0) return '';
  const lines = entries.map(([name, spec]) => {
    const kind =
      spec.required === true
        ? 'required'
        : spec.default !== undefined
          ? `default: ${JSON.stringify(spec.default)}`
          : 'optional';
    const filled =
      spec.from === 'message'
        ? '; the message you send fills it, so do not pass it as an input too'
        : '';
    return `    - ${name} (${kind}${filled})${spec.description ? `: ${spec.description}` : ''}\n`;
  });
  return `  Inputs:\n${lines.join('')}`;
}

/**
 * Format workflow list for the orchestrator prompt: what can be started, then what cannot and why.
 * When the base branch was last fetched is left out: it changes on every turn, and with it the
 * prompt the provider caches.
 */
export function formatWorkflowSection({
  workflows,
  notStartable,
  problem,
}: PromptWorkflows): string {
  // Every launch of an include-only workflow is refused, so it is not offered here.
  const launchable = workflows.filter(w => !isIncludeOnly(w.inputs));
  const offered = launchable.map(w => {
    const deprecation = w.deprecated ? `  Deprecated: ${w.deprecated.message}\n` : '';
    return `**${w.name}**\n  ${w.description}\n${deprecation}${formatInputs(w.inputs)}  Type: DAG (${String(w.nodes.length)} nodes)\n\n`;
  });
  const withheld = [
    ...(problem === undefined
      ? []
      : [`The workflows here cannot be read as a start reads them: ${problem}\n\n`]),
    ...(notStartable.length === 0
      ? []
      : [
          'These workflows exist but cannot be started. Do not start them. When the user wants one, say why:\n',
          ...notStartable.map(
            ({ name, message }) =>
              `- ${name}: ${message === problem ? 'the reason above' : message}\n`
          ),
          '\n',
        ]),
  ];
  if (offered.length === 0 && withheld.length === 0)
    return 'No workflows available. Users can create workflows in `.archon/workflows/` as YAML files.\n';
  return [...offered, ...withheld].join('');
}

/** WorkflowResult type for prompt context injection */
export interface WorkflowResultContext {
  workflowName: string;
  runId: string;
  summary: string;
}

/**
 * Format recent workflow results for injection into the orchestrator prompt.
 * Returns empty string when there are no results; buildFullPrompt checks for
 * a non-empty string before including the section in the prompt.
 */
export function formatWorkflowContextSection(results: readonly WorkflowResultContext[]): string {
  if (results.length === 0) return '';

  let section = '## Recent Workflow Results\n\n';
  section +=
    'The following workflows recently ran in this conversation. ' +
    'Use this context to answer follow-up questions.\n\n';

  for (const r of results) {
    section += `**${r.workflowName}** (run: ${r.runId})\n`;
    section += r.summary + '\n\n';
  }

  return section.trimEnd();
}

/** The paused run a conversation's pause belongs to. */
export interface PausedGateContext {
  run: WorkflowRun;
  /** What the run needs, by attention's own read (`readRunNeeds`): the section decides none of it. */
  needs: RunNeeds;
  /**
   * The surface the user reads the agent's answer on. Spells the explicit commands the
   * agent may tell the user to type. Omitted means the CLI's `archon workflow <command>`.
   */
  surface?: WorkflowCommandSurface;
}

const PAUSED_RUN_HEADER = '## Paused run\n\n';

/**
 * Format the "a run in this conversation is paused" section.
 *
 * This is the ONLY thing that tells the chat agent a pause is open. It states the
 * facts of the pause; it does NOT name a tool, because the answer reaches different
 * providers by different routes (the `attentionAnswer` operation tool on Claude/Codex/Pi,
 * the `archon workflow answer --ref` CLI section on the others). Both routes are described
 * elsewhere in the same prompt.
 *
 * Returns '' when there is nothing for the agent to decide: an answered wait is
 * awaiting its continuation, not a human.
 */
export function formatPausedGateSection({
  run,
  needs,
  surface = CLI_WORKFLOW_SURFACE,
}: PausedGateContext): string {
  // Its questions are withdrawn: its executor records the cancel, or an operator abandons it.
  if (runStopRequest(run) !== undefined) return '';
  const lead = `Run \`${run.id}\` (**${run.workflow_name}**) is paused`;
  // A prompt stays one size however many sub-runs the run waits on.
  const lines = runNeedLines(surface, run, needs, { subRuns: 'when_quiet' }).join('\n');
  // Only a running run holds several items.
  const [item] = needs.items;
  switch (item?.kind) {
    case undefined:
      // Nothing needs a person: an answered wait awaiting continuation, a durable `wait:`, or an
      // operator's own pause. Offering any of those to the agent invites a second decision the
      // operations reject.
      return readChildBlock(run) === undefined
        ? ''
        : PAUSED_RUN_HEADER +
            `${lead} waiting on its sub-runs. This run has ` +
            'nothing you can answer; each sub-run is its own attention item.\n' +
            lines;
    // Only a running run holds these.
    case 'stalled':
    case 'stopping':
    case 'owner_elsewhere':
      return '';
    case 'unreadable':
    case 'owner_lost':
      return (
        PAUSED_RUN_HEADER +
        `${lead} with nothing you can answer. ` +
        'Do not resolve it. Tell the user what it needs:\n' +
        lines
      );
    case 'usage_limit':
      // The lines are the run view's own, so chat names the credential and the switch as
      // `workflow get` does; the prose around them says when to use which.
      return (
        PAUSED_RUN_HEADER +
        `${lead} on a provider usage or rate limit and ` +
        'tries again on its own; if the limit persists, it pauses again. It has nothing you can ' +
        'answer. Of the steps below, offer a credential switch, when one is listed, only if the ' +
        'user wants it to go on another account; a resume only if they want to try sooner; and ' +
        'abandon only if they want it stopped:\n' +
        lines
      );
    case 'ask':
      return (
        '## Paused, needs attention\n\n' +
        `${lead} until it gets an answer in the '${item.form}' form:\n\n` +
        `> ${item.message.replace(/\n/g, '\n> ')}\n\n` +
        pauseAnswerLines(surface, queueItemPause(item)).join('\n') +
        `\nAbandon it if it should not continue: \`${spellRunCommand(surface, 'abandon', run.id)}\`` +
        '\n\nOnly answer what the user actually decided; an undeclared option is refused.'
      );
  }
}

/** The provider transport for launching and managing workflow runs. */
export type LaunchChannel = 'tools' | 'cli';

/** Who the chat prompt is written for. */
export interface PromptAudience {
  /**
   * The assistant's shell acts as the chatting member (its turn credential), not as the
   * operator, so it is not told to run commands the CLI refuses it.
   */
  readonly member: boolean;
  /** Whether the message's sender may use `admin` operations (`adminMay`). */
  readonly mayAdmin: boolean;
  /**
   * The surface's `IWorkflowPlatform.projectChoice`: how the user chooses the project where no
   * choice outlives the message. Project Selection states it; the other sections refer there.
   */
  readonly projectChoice?: string;
}

/** The project operations the prompt teaches, by how a withheld one is named to the user. */
const PROJECT_OPERATIONS = {
  projectAdd: 'register',
  projectMove: 'move',
  projectRemove: 'remove',
} as const satisfies Partial<Record<keyof typeof operatorDeclarations, string>>;
type ProjectOperation = keyof typeof PROJECT_OPERATIONS;

/** Which project operations the prompt teaches: those the actor each one runs as may use. */
type TaughtOperations = { readonly [N in ProjectOperation]: boolean };

/**
 * A project operation runs as the message's sender when it is a tool, and as the shell's actor
 * when it is an `archon` command: the operator, unless the shell acts as the member.
 */
function taughtProjectOperations(
  channel: LaunchChannel,
  { member, mayAdmin }: PromptAudience
): TaughtOperations {
  const actorMayAdmin = mayAdmin || (channel === 'cli' && !member);
  const teaches = (name: ProjectOperation): boolean =>
    roleAdmits(operatorDeclarations[name].permission, actorMayAdmin);
  return {
    projectAdd: teaches('projectAdd'),
    projectMove: teaches('projectMove'),
    projectRemove: teaches('projectRemove'),
  };
}

/**
 * The one line that replaces what the prompt withholds: the user is told who can do it,
 * rather than offered something the operation table refuses them. Empty when none is withheld.
 */
function withheldLine(taught: TaughtOperations): string {
  const verbs = (Object.keys(PROJECT_OPERATIONS) as ProjectOperation[])
    .filter(name => !taught[name])
    .map(name => PROJECT_OPERATIONS[name]);
  const last = verbs.pop();
  if (last === undefined) return '';
  const list = verbs.length > 0 ? `${verbs.join(', ')} or ${last}` : last;
  return `To ${list} a project, the user needs an admin. Say so, and do not offer a command or the Web UI action for it. ${ADMIN_GRANT}\n`;
}

const REGISTERED_NAME = `Use the name returned by registration for subsequent workflow and project commands; registration may add a suffix. Two clones of one registered remote cannot be separate projects; use worktrees for parallel checkouts.`;

/** Project Setup for a provider that calls the operations as typed tools. */
function toolsProjectSetup(taught: TaughtOperations): string {
  const register = operatorDeclarations.projectAdd.name;
  const move = operatorDeclarations.projectMove.name;
  const remove = operatorDeclarations.projectRemove.name;
  const registerExample = {
    url: 'https://github.com/{owner}/{repo}',
  } satisfies z.input<typeof addProjectInputSchema>;
  const withheld = withheldLine(taught);
  return `${withheld && `${withheld}\n`}${
    taught.projectAdd
      ? `When a user asks to add or clone a repository, call the \`${register}\` tool with \`url\`, its address: Archon clones it and registers the clone, e.g.
   ${register}(url: "${registerExample.url}")
Do not clone it in your shell, which may have no access to it. When the user wants the clone in a directory of their choice, ask them to clone it there, then register that directory.
When a user asks to register an existing local directory, call the \`${register}\` tool with \`path\`, the directory's absolute path, and \`name\` when the user names the project.
Pass \`folder: true\` when the user wants Archon to run in place without managing git.
A folder project may itself be a git repository. Git belongs to the user and agent.
Without \`folder\`, a path registers its git repository's root, and a path in no git repository is refused; pass \`folder: true\` for it.

`
      : ''
  }${
    taught.projectMove
      ? `When a user asks to move a registered project to another directory, call the \`${move}\` tool with \`project\`, its id, name or key, and \`path\`, the new directory's absolute path.

`
      : ''
  }${
    taught.projectRemove
      ? `When a user asks to remove a registered project, call the \`${remove}\` tool with \`project\`, its id, name or key. If it refuses, tell the user why, naming the work that holds the project when there is some. Pass \`force: true\` only when the user asks for it after hearing that.

`
      : ''
  }${REGISTERED_NAME}`;
}

/** Project Setup for a provider that reaches Archon through its shell: the user runs the commands. */
function cliProjectSetup(taught: TaughtOperations, projectChoice: string | undefined): string {
  const withheld = withheldLine(taught);
  const addCommand = operatorDeclarations.projectAdd.cli.command.join(' ');
  return `${withheld}${
    taught.projectAdd
      ? `Registering a project needs an admin. Ask the user to register it, with Add Project in the Web UI or on the CLI. A repository by its address, which Archon clones (the CLI with that machine's own Git login):
   archon ${addCommand} --url "{repository-url}"
Do not clone it in your shell, which may have no access to it. An existing local directory:
   archon ${addCommand} --path "{absolute-path}" --name "{project-name}"
For in-place execution without Archon-managed git:
   archon ${addCommand} --path "{absolute-path}" --name "{project-name}" --folder
A folder project may itself be a git repository. Without --folder, a path registers its git repository's root, and a path in no git repository is refused; it needs --folder.
Displaying a command does not execute it. ${
          projectChoice === undefined
            ? 'After registration, ask the user to submit /setproject <name> in this conversation.'
            : 'After registration, tell the user to choose the project as Project Selection says.'
        }
`
      : ''
  }${
    taught.projectMove
      ? `To move a registered project to another directory, ask the user to run:
   archon ${operatorDeclarations.projectMove.cli.command.join(' ')} --project "{project-name}" --path "{absolute-path}"
`
      : ''
  }${
    taught.projectRemove
      ? `To remove a registered project, ask the user to run:
   archon ${operatorDeclarations.projectRemove.cli.command.join(' ')} --project "{project-name}"
`
      : ''
  }
${REGISTERED_NAME}`;
}

/** How the user chooses the project, and what needs one. */
function projectSelectionSection(
  channel: LaunchChannel,
  projectChoice: string | undefined,
  projectName: string | undefined
): string {
  const needsProject = !projectName && channel === 'cli';
  const ambiguous = 'If a requested project is ambiguous, ask which project the user means.';
  if (projectChoice !== undefined) {
    return `## Project Selection

This conversation ends with your reply, so no project chosen in it lasts. General questions work without a project. When the user has to choose or change the project, tell them:

> ${projectChoice}

${needsProject ? 'Before launching or managing runs, tell the user to choose a registered project that way.' : ambiguous}`;
  }
  if (!projectName && channel === 'tools') {
    const start = operatorDeclarations.runStart.name;
    return `## Project Selection

This conversation has no project and needs none to answer questions, or to read and manage runs. A read without \`project\` covers every project.
- A start names its project. When it is unclear which one the user means, ask. Name the project in your reply.
- Available Workflows lists only what every project has. A project can have workflows of its own: when the user names one that is not listed, pass that exact name and the project to \`${start}\`, which refuses an unknown one. When the user asks which workflows a project has, say that this conversation does not list the project's own.
- When something needs a conversation with a project, say so and name the way on: a conversation of that project (in the console, the project's Chat tab), or \`/setproject <name>\`, which the user submits here to move this conversation into the project.`;
  }
  return `## Project Selection

Ask the user to submit \`/setproject <name>\` in this conversation or thread to persist its active project and enable project run management. Registration alone does not bind the conversation. General questions work without a project.
${needsProject ? 'Before launching or managing runs, ask the user to select a registered project with /setproject <name>, or to use a conversation of that project (in the console, its Chat tab).' : ambiguous}`;
}

/**
 * Build the routing rules section, optionally scoped to a specific project.
 * When projectName is provided, rule #4 defaults to that project instead of asking.
 * A `member`'s shell acts as that member (its turn credential), so it is not told to run
 * commands the CLI refuses it, nor that its launches use the CLI's identity. A project
 * operation is taught only when the actor it runs as may use it (`taughtProjectOperations`).
 */
export function buildRoutingRulesWithProject(
  channel: LaunchChannel,
  audience: PromptAudience,
  projectName?: string
): string {
  const { member, projectChoice } = audience;
  const taught = taughtProjectOperations(channel, audience);
  const rule4 = projectName
    ? `4. If ambiguous which project → use **${projectName}** (the active project)`
    : '4. If ambiguous which project → ask the user';

  const { workflowValidate } = operatorDeclarations;
  const checkBeforeReady = `After you write or change a workflow, check it with ${
    channel === 'tools'
      ? `\`${workflowValidate.name}\``
      : `\`archon ${workflowValidate.cli.command.join(' ')} <workflow> --project ${projectName ? JSON.stringify(projectName) : '<project>'} --checkout . --json\` in the checkout you wrote it in`
  } and fix what it reports before you call it ready.`;

  const routingRules = `## Routing Rules

1. If the user asks a question, wants to explore code, or needs help → answer directly
2. If the user wants structured development work → invoke the appropriate workflow
3. If the user mentions a specific project → use that project's name
${rule4}
5. If no project needed (general question) → answer directly without workflow
${taught.projectAdd ? '6. If the user wants to add a new project → register it (see below)' : '6. If the user wants to add a new project → registering it needs an admin (see below)'}

In the examples below, {workflow-name} is an illustrative placeholder: replace it with the exact name of an appropriate workflow from Available Workflows. Never invoke the placeholder literally. If the user wants work done but no listed workflow fits, ${channel === 'tools' || member ? 'say so' : 'run `archon telemetry no-match` once, then explain that'} instead of inventing a name. Do not report no match for ordinary questions or missing project/input details. Identify the closest available option and its limits, offer to author a workflow for repeatable work, or suggest using a coding agent directly for one-off work. ${checkBeforeReady} Do not recommend deprecated workflows when a non-deprecated workflow fits; follow the deprecation guidance in Available Workflows.`;

  const promptRules = (
    arg: string
  ): string => `- The ${arg} MUST be a complete, self-contained task description that fully captures the user's intent.
- Synthesize the prompt from conversation context — do NOT use vague references like "do what we discussed" or "yes, go ahead."
- The prompt should make sense to someone with NO knowledge of the conversation history.`;

  const exampleTask =
    'Fix GitHub issue #42: the login form rejects valid email addresses. Check the issue against the current code, fix the root cause, and open a reviewed pull request.';

  const projectSelection = projectSelectionSection(channel, projectChoice, projectName);

  if (channel === 'tools') {
    const start = operatorDeclarations.runStart.name;
    const resume = operatorDeclarations.runResume.name;
    const startExample = {
      workflow: '{workflow-name}',
      project: 'my-project',
      message: exampleTask,
    } satisfies Partial<RunStartInput>;
    return `${routingRules}

${projectSelection}

## Starting a Workflow

To start a workflow, call the \`${start}\` tool with:
- \`workflow\`: the exact workflow name from Available Workflows
- \`project\`: the registered project, by name, id or key. Not a path
- \`message\`: the task
- \`inputs\`: an object with a value for each declared input the user gave one for, such as {"base_branch": "dev"}. Leave it out when there is none

Rules:
${promptRules('`message`')}
- If a required input is missing, ask the user for it before calling \`${start}\`. Never guess it.
- Leave out \`conversation\` and \`pullRequest\`: they are filled in, so the run streams into this conversation, and in a pull request's thread it works on that pull request's head. Name another checkout only when the user asks for one.
- Start one run unless the user asked for more.
- \`${start}\` always starts a new run. Continue an earlier run only when the user asks to continue that run: call \`${resume}\` with its id as \`run\`. A paused or failed run of the same workflow is by itself no reason to resume, adopt or supersede it. When you do not have the run's id, look it up with \`${operatorDeclarations.runList.name}\` and the \`project\`, and ask the user when several match. Before you resume a run, read it with \`${operatorDeclarations.runGet.name}\`: why it stopped, and whether it still waits for an answer.

The call answers once the run is admitted, queued or refused, so tell the user what it says in this same reply:
- \`admitted\`: the run started. Never claim it finished.
- \`queued\`: it waits behind the run or start its \`disposition.blocker\` names. Say which. When that is a paused run, the new one waits until the paused run is resumed and ends, or is abandoned.
- \`pending\`: it is recorded and starts once a host prepares it.
- A refusal: say it did not start, and why. After \`start_not_prepared\` or \`start_unreadable\` the start is recorded: say so, and do not start it again.

Routing behavior:
- If the user clearly wants work done (e.g., "create a plan for X", "implement Y", "fix Z") → briefly explain what you're doing and call \`${start}\`.
- If the user is asking a question or it's unclear whether they want a workflow → answer their question directly. You may offer to run a suitable workflow from Available Workflows if one fits, but do NOT call \`${start}\`.

Example (clear intent):
User: "Fix issue #42, the login form rejects valid emails"
Response: I'll take issue #42 through to a reviewed pull request.
${start}(${Object.entries(startExample)
      .map(([name, value]) => `${name}: "${value}"`)
      .join(', ')})

Example (ambiguous — answer directly):
User: "What do you think about adding dark mode?"
Response: "Adding dark mode would involve... [answer the question]. If you'd like me to create a plan for this, I can run one if a suitable workflow is available." Do NOT call \`${start}\`.

## Finding work and runs

- \`${operatorDeclarations.itemList.name}\`: the work in flight on items, with where each item stands.
- \`${operatorDeclarations.itemGet.name}\`: one item whole, by its project and key or by a run on it: its runs, open questions, answers with the option chosen, and its rulings and links with their ids.
- \`${operatorDeclarations.runList.name}\`: the runs, on an item or not, with their full ids. Use it for "what is running?" (\`status\`: ${LIVE_WORKFLOW_STATUSES.join(', ')}) and to find the run an operation needs. Pass \`project\`; without it, it lists every project.
- \`${operatorDeclarations.runGet.name}\`: one run by its full id, or the id of a start that still waits. Use it for why a run failed and at which step, what it waits for or needs, and what it returned. \`verbose\` adds each node's output.
- \`${operatorDeclarations.attentionFeed.name}\`: what needs someone, such as a question a run asks.

## Project Setup

${toolsProjectSetup(taught)}`;
  }

  return `${routingRules}

${projectSelection}

## Workflow Launch via CLI

${projectName ? 'Launch only when the user clearly requests work and a listed workflow fits. Use the existing CLI in the registered project directory.' : 'Once the user selects a project, use the existing CLI in its registered directory. Do not launch from the projectless workspace.'}
- Use \`archon workflow run --workflow <workflow> --project ${projectName ? JSON.stringify(projectName) : '<project>'} --message "<message>" --no-follow\`.
${promptRules('message')}
- Pass declared workflow inputs with \`--input name=value\` for each value. Ask for missing required inputs before launching.
- Quote every shell argument safely, including paths, task text and inputs. Preserve embedded quotes and apostrophes; never interpolate user text as shell code.
- Use the selected project's listed directory. ${projectChoice === undefined ? 'To change projects, ask the user to submit /setproject <name> first.' : 'To change projects, tell the user how, as Project Selection says.'}
- Launch at most once per reply. For questions or unclear intent, answer directly without launching.
- Detached launches are headless: they ${member ? 'run as the user you are chatting with' : 'use CLI identity'}, have no originating-chat progress or result delivery, and return a run ID. Inspect that ID with the CLI; never claim the run has finished just because launch returned.

## Project Setup

${cliProjectSetup(taught, projectChoice)}`;
}

/**
 * Build the full orchestrator system prompt.
 * Includes all registered projects, available workflows, and routing instructions.
 */
export function buildOrchestratorPrompt(
  codebases: readonly Codebase[],
  workflows: PromptWorkflows,
  channel: LaunchChannel,
  audience: PromptAudience
): string {
  let prompt = `# Archon Orchestrator

You are Archon, an intelligent coding assistant that manages multiple projects.
Your working directory is ${getArchonWorkspacesPath()}/ where all projects live.
You can answer questions directly or invoke workflows for structured development tasks.

## Registered Projects

`;

  if (codebases.length === 0) {
    prompt += taughtProjectOperations(channel, audience).projectAdd
      ? 'No projects registered yet. Ask the user for the address of a repository or a local directory to add.\n\n'
      : 'No projects registered yet. Registering one needs an admin.\n\n';
  } else {
    for (const codebase of codebases) {
      prompt += formatProjectSection(codebase);
      prompt += '\n';
    }
  }

  prompt += '## Available Workflows\n\n';
  prompt += formatWorkflowSection(workflows);

  prompt += buildRoutingRulesWithProject(channel, audience);

  return prompt;
}

/**
 * Build a project-scoped orchestrator system prompt.
 * The scoped project is shown prominently; other projects are listed separately.
 * Routing rules default to the scoped project when ambiguous.
 */
export async function buildProjectScopedPrompt(
  scopedCodebase: Codebase,
  allCodebases: readonly Codebase[],
  workflows: PromptWorkflows,
  channel: LaunchChannel,
  audience: PromptAudience
): Promise<string> {
  const otherCodebases = allCodebases.filter(c => c.id !== scopedCodebase.id);

  let prompt = `# Archon Orchestrator

You are Archon, an intelligent coding assistant that manages multiple projects.
Your working directory is ${getArchonWorkspacesPath()}/ where all projects live.
You can answer questions directly or invoke workflows for structured development tasks.

This conversation is scoped to **${scopedCodebase.name}**. Use this project for all workflow invocations unless the user explicitly mentions a different project.

## Active Project

${formatProjectSection(scopedCodebase, await resolveProjectAssistant(scopedCodebase))}
`;

  if (otherCodebases.length > 0) {
    prompt += '## Other Registered Projects\n\n';
    for (const codebase of otherCodebases) {
      prompt += formatProjectSection(codebase);
      prompt += '\n';
    }
  }

  prompt += '## Available Workflows\n\n';
  prompt += formatWorkflowSection(workflows);

  prompt += buildRoutingRulesWithProject(channel, audience, scopedCodebase.name);

  return prompt;
}

/**
 * CLI transport for inspecting and controlling runs in a registered project. `projectChoice`
 * is `PromptAudience`'s.
 */
export function buildRunManagementSection(codebaseId?: string, projectChoice?: string): string {
  return `## Managing Workflow Runs

You can inspect and control this project's workflow runs directly via the \`archon\` CLI (bash) — you do NOT need to invoke a workflow for run management. Add \`--json\` to any command for a single clean, machine-readable line.

${codebaseId ? `Add \`--${CHAT_PROJECT_ID_ARG} ${JSON.stringify(codebaseId)}\` to \`workflow status\` so the CLI keeps it within the selected project; every other command below names the project or the run itself. ` : ''}Run these from the registered project directory (repo or folder). Use its listed path, not the projectless workspace at \`${getArchonWorkspacesPath()}/\`. Queries and by-ID operations stay within this project; do not use \`--all\`, and give \`--project\` only this project. ${projectChoice === undefined ? 'Ask the user to switch projects with /setproject <name> when needed.' : 'When the user needs another project, tell them how to choose it, as Project Selection says.'}

- \`archon workflow runs${codebaseId ? ` --project ${JSON.stringify(codebaseId)}` : ''} [--json]\` — recent runs of ALL statuses for this project, with their full ids (the \`${operatorDeclarations.runList.name}\` operation; it takes no \`--${CHAT_PROJECT_ID_ARG}\`)
- \`archon workflow get <run-id> [--json]\` — one run: why it failed and at which step, how a failed run goes on, what it waits for or needs, and what it returned; \`--verbose\` adds each node's output (the \`${operatorDeclarations.runGet.name}\` operation; it takes no \`--${CHAT_PROJECT_ID_ARG}\`: it reads the run it names, so name only a run of this project). Read a run with it before you resume it
- \`${getItemCommand({ project: null })} [--json]\` — one item whole: its runs, open questions, answers with the option chosen, and its rulings and links with their ids (the \`${operatorDeclarations.itemGet.name}\` operation; it takes no \`--${CHAT_PROJECT_ID_ARG}\`). \`${getItemCommand({ run: '<run-id>' })}\` reads the item that run is on
- \`archon workflow status [--json]\` — active runs only (running/paused) for this project
- \`archon workflow run --workflow <workflow> --project <project> --message "<message>" --no-follow\` — start a run in the background (returns once it is admitted or queued). It takes \`--project\`, never \`--${CHAT_PROJECT_ID_ARG}\`: name this project
- \`archon workflow answer --ref <ref> --choose <decision> [--text <text>]\` — answer a paused run's question. The paused-run section of this prompt, or \`archon workflow attention <run-id>\`, gives the exact ref and the choices it accepts; use one of those commands as given. Pass the user's own words as the text, never a summary: the next node reads the text as the wait's output. With \`--json\`, its \`continuation.kind\` says who continues the run: on \`scheduled\` a waker continues it, so do not resume; on \`not_scheduled\` (no waker runs on this install) or \`not_continuable\` (no waker takes the run up), run its \`continuation.resumeCommand\` or the run stays stranded; on \`waker_unknown\` (whether a waker runs cannot be known), read the run first (\`${operatorDeclarations.runGet.name}\`, \`archon workflow get <run-id>\`) and run its \`continuation.resumeCommand\` only if it is still paused.
- \`archon workflow resume --run <run-id> [--json]\` — continue a failed or paused run, skipping completed nodes: it hands the run to a background process and returns once that process has claimed it; follow it with \`archon workflow logs <run-id> --follow\` or \`archon workflow wait <run-id>\`. A refusal carries a \`code\`, and \`final: true\` means resuming again cannot work until something else changes the run. It takes the run's full id and no \`--${CHAT_PROJECT_ID_ARG}\`: it acts on the run it names, so name only a run of this project
- \`archon workflow cancel --run <run-id> [--json]\` — stop a run that has not ended, or withdraw a pending one: its process is stopped first when it executes nothing else, and is otherwise asked to stop the run and its unfinished sub-runs at its next status check and to record them cancelled itself; it refuses (pointing at abandon) when no process executes the run, as for most paused runs. It takes the run's full id and no \`--${CHAT_PROJECT_ID_ARG}\`: it acts on the run it names, so name only a run of this project
- \`archon workflow abandon --run <run-id> [--json]\` — discard a run whose owner is gone: it stops a live detached owner first, and when no owner answers it records \`cancelled\` and prints the host and pid the run recorded. Like cancel, it takes the run's full id and no \`--${CHAT_PROJECT_ID_ARG}\`

When the user asks what's running, whether a run passed/failed, or to answer / resume / cancel a run, use these commands directly instead of invoking a workflow. \`archon <command> --help\` has every flag, and the \`archon-cli\` skill, if it is loaded, says how to act for the user.`;
}

/**
 * This conversation's id, which operations that act on a conversation take: the `scope` of
 * the workflow sessions saved for it. Without it the assistant could reset only every scope.
 * A `member`'s assistant acts as that member (its turn credential), so it is not taught what
 * the operator table refuses a member, and is told how to treat a refusal.
 */
function formatConversationSection(conversationId: string, member: boolean): string {
  const scope = `## This Conversation

This conversation's id is \`${conversationId}\`. It is the \`scope\` of the workflow sessions saved for this conversation: to make a workflow forget its earlier sessions here, reset them with this scope (the \`nodeSessionReset\` operation, or \`archon workflow reset-sessions --workflow <name> --scope ${conversationId}\`).`;
  if (!member) return `${scope} Reset every scope only when the user asks for every conversation.`;
  return `${scope}

## Acting for This User

Every \`archon\` command and operation you run here acts as the user you are chatting with, not as the install operator, and is allowed or refused as it would be for that user. Answer, resume, cancel or abandon only runs this user started, unless they are an admin. Other \`archon\` commands than the operator operations and reads of runs are refused in this chat. When something is refused, tell the user why; do not try another way around it.`;
}

/** Build cacheable chat context with the selected launch and run-management transport. */
export async function buildOrchestratorSystemAppend(
  conversation: Conversation,
  codebases: readonly Codebase[],
  workflows: PromptWorkflows,
  channel: LaunchChannel,
  audience: PromptAudience
): Promise<string> {
  const scopedCodebase = conversation.codebase_id
    ? codebases.find(c => c.id === conversation.codebase_id)
    : undefined;

  const prompt = await (scopedCodebase
    ? buildProjectScopedPrompt(scopedCodebase, codebases, workflows, channel, audience)
    : buildOrchestratorPrompt(codebases, workflows, channel, audience));
  const conversationSection = formatConversationSection(conversation.id, audience.member);
  return scopedCodebase && channel === 'cli'
    ? `${prompt}\n\n${buildRunManagementSection(scopedCodebase.id, audience.projectChoice)}\n\n${conversationSection}`
    : `${prompt}\n\n${conversationSection}`;
}
