import { defineNativeToolInputSchema, type NativeTool } from '@archon/providers/types';
import { createLogger, captureWorkflowNoMatch } from '@archon/paths';
import type { WorkflowWithSource } from '@archon/workflows/schemas/workflow';
import {
  resolveTopLevelInputs,
  WorkflowMissingInputsError,
} from '@archon/workflows/utils/workflow-requirements';
import { WorkflowInputContractError } from '@archon/workflows/workflow-inputs';
import { z } from 'zod';
import type { Codebase } from '../types';
import { toError } from '../utils/error';

/** Lazy-initialized logger (deferred so test mocks can intercept createLogger) */
let cachedLog: ReturnType<typeof createLogger> | undefined;
function getLog(): ReturnType<typeof createLogger> {
  if (!cachedLog) cachedLog = createLogger('orchestrator.chat_tools');
  return cachedLog;
}

export interface ProjectRegistration {
  projectName: string;
  projectPath: string;
  folder?: boolean;
}

/** A workflow launch the chat agent asked for, resolved and awaiting dispatch after the turn. */
export interface ChatLaunch {
  entry: WorkflowWithSource;
  missId?: string;
  codebase: Codebase;
  prompt: string;
  /** Declared inputs resolved at the tool boundary, empty when none; the dispatch gate validates them again. */
  inputs: Record<string, string>;
}

/**
 * Find a codebase by exact name or by last path segment (e.g., "repo" matches "owner/repo").
 * Project names are case-insensitive.
 */
export function findCodebaseByName(
  codebases: readonly Codebase[],
  projectName: string
): Codebase | undefined {
  const projectLower = projectName.toLowerCase();
  return codebases.find(c => {
    const nameLower = c.name.toLowerCase();
    return nameLower === projectLower || nameLower.endsWith(`/${projectLower}`);
  });
}

export const INVOKE_WORKFLOW_SCHEMA = defineNativeToolInputSchema({
  properties: {
    workflow: {
      kind: 'string',
      description: 'Exact workflow name from Available Workflows.',
    },
    project: {
      kind: 'string',
      description: 'Registered project NAME (e.g. "my-project"), not an ID or path.',
    },
    prompt: {
      kind: 'string',
      description:
        'Complete, self-contained task description that someone with no knowledge of this conversation could act on.',
    },
    miss_id: {
      kind: 'string',
      description:
        'Reference returned by report_workflow_no_match. Reuse it on each workflow the user explicitly chooses as a step of that same task in this project chat. Omit it for unrelated or ambiguous work, even in the same conversation.',
    },
    inputs: {
      kind: 'string',
      description:
        'JSON object mapping the workflow\'s declared input names (see Available Workflows) to string values, e.g. {"base_branch":"dev"}. Omit when you supply none. Never guess a required value: ask the user.',
    },
  },
  required: ['workflow', 'project', 'prompt'],
});

export interface InvokeWorkflowContext {
  workflows: readonly WorkflowWithSource[];
  /** Read at call time, so a project `register_project` created earlier in the turn resolves. */
  listCodebases: () => Promise<readonly Codebase[]>;
  /**
   * Queue the launch for dispatch after the turn ends. Returns `null` when accepted, or
   * the launch already queued this turn, which is kept and named in the refusal.
   */
  onLaunch: (launch: ChatLaunch) => ChatLaunch | null;
}

const inputsMapSchema = z.record(z.string(), z.string());

/** Parse the agent's `inputs` argument. `undefined` = none supplied, `null` = malformed. */
function parseInputsArgument(raw: unknown): Record<string, string> | undefined | null {
  if (raw === undefined || (typeof raw === 'string' && raw.trim() === '')) return undefined;
  if (typeof raw !== 'string') return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  const result = inputsMapSchema.safeParse(parsed);
  return result.success ? result.data : null;
}

/**
 * Parse the agent's `inputs` argument and validate it with the dispatch gate's own resolver,
 * so the tool and the gate cannot disagree. Returns the refusal to hand back to the agent, or
 * the resolved map.
 */
function resolveLaunchInputs(
  entry: WorkflowWithSource,
  raw: unknown
): { refusal: string } | { inputs: Record<string, string> } {
  const supplied = parseInputsArgument(raw);
  if (supplied === null) {
    return {
      refusal:
        'invoke_workflow: inputs must be a JSON object mapping input names to string values. Nothing was launched.',
    };
  }
  const workflow = entry.workflow;
  try {
    return { inputs: resolveTopLevelInputs(workflow, supplied) ?? {} };
  } catch (e: unknown) {
    if (e instanceof WorkflowMissingInputsError) {
      const missing = e.missing
        .map(name => {
          const description = workflow.inputs?.[name]?.description;
          return description ? `'${name}' (${description})` : `'${name}'`;
        })
        .join(', ');
      return {
        refusal: `${workflow.name} needs input${e.missing.length === 1 ? '' : 's'} ${missing}. Ask the user for ${e.missing.length === 1 ? 'it' : 'them'}, then call invoke_workflow again with inputs. Nothing was launched.`,
      };
    }
    if (e instanceof WorkflowInputContractError) {
      return { refusal: `${e.message} Nothing was launched.` };
    }
    throw e;
  }
}

/** ` with inputs: a=1, b=2` for the queued result, or nothing when no inputs were supplied. */
function describeInputs(inputs: Record<string, string>): string {
  const names = Object.keys(inputs).sort();
  if (names.length === 0) return '';
  return ` with inputs: ${names.map(name => `${name}=${inputs[name]}`).join(', ')}`;
}

/**
 * The `invoke_workflow` native tool. Resolves the workflow, project and declared inputs at
 * call time and queues the launch; the orchestrator dispatches it once the turn ends, through
 * the shared dispatch path, so gates (including the inputs gate, which validates
 * the map again before any cost), isolation hints and foreground/background choice stay
 * identical. Dispatching inside the call would block the agent loop for a whole
 * foreground workflow.
 */
export function buildInvokeWorkflowTool(ctx: InvokeWorkflowContext): NativeTool {
  return {
    name: 'invoke_workflow',
    description:
      'Launch a workflow on a registered project. The run starts after your reply ends; at most one launch per reply.',
    inputSchema: INVOKE_WORKFLOW_SCHEMA,
    handler: async (input): Promise<string> => {
      try {
        const workflowName = typeof input.workflow === 'string' ? input.workflow.trim() : '';
        const projectName = typeof input.project === 'string' ? input.project.trim() : '';
        const prompt = typeof input.prompt === 'string' ? input.prompt.trim() : '';
        if (workflowName === '') return 'invoke_workflow: workflow is required.';
        if (projectName === '') return 'invoke_workflow: project is required.';
        if (prompt === '') return 'invoke_workflow: prompt is required.';

        const entry = ctx.workflows.find(w => w.workflow.name === workflowName);
        if (entry === undefined) {
          const names = ctx.workflows.map(w => w.workflow.name).join(', ');
          return `No workflow named "${workflowName}". Available: ${names || '(none)'}`;
        }
        const codebases = await ctx.listCodebases();
        const codebase = findCodebaseByName(codebases, projectName);
        if (codebase === undefined) {
          const names = codebases.map(c => c.name).join(', ');
          return `No registered project matches "${projectName}". Registered projects: ${names || '(none)'}`;
        }

        const resolved = resolveLaunchInputs(entry, input.inputs);
        if ('refusal' in resolved) return resolved.refusal;
        const { inputs } = resolved;

        const missId = z.uuid().safeParse(input.miss_id);
        const queued = ctx.onLaunch({
          entry,
          codebase,
          prompt,
          inputs,
          ...(missId.success ? { missId: missId.data } : {}),
        });
        if (queued !== null) {
          return `Only one workflow launch per reply: ${queued.entry.workflow.name} on ${queued.codebase.name} is already queued. Nothing else was launched.`;
        }
        getLog().info(
          {
            workflowName: entry.workflow.name,
            codebaseId: codebase.id,
            // Names only, never values — a supplied value is user content.
            inputNames: Object.keys(inputs),
          },
          'chat_tools.invoke_workflow_queued'
        );
        return `Queued ${entry.workflow.name} on ${codebase.name}${describeInputs(inputs)}. It starts when your reply ends; tell the user what you launched, and do not call invoke_workflow again this turn.`;
      } catch (e: unknown) {
        const err = toError(e);
        getLog().error({ err }, 'chat_tools.invoke_workflow_failed');
        throw err;
      }
    },
  };
}

export const REGISTER_PROJECT_SCHEMA = defineNativeToolInputSchema({
  properties: {
    name: { kind: 'string', description: 'Project name to register.' },
    path: { kind: 'string', description: 'Absolute path of the local directory.' },
    folder: {
      kind: 'boolean',
      description:
        'true only when the user explicitly wants a folder project that runs in place without Archon managing git.',
    },
  },
  required: ['name', 'path'],
});

/**
 * The `register_project` native tool. Registers inside the call, unlike `invoke_workflow`:
 * registration is quick and the agent may need the result to continue (clone, register,
 * then answer).
 */
export function buildRegisterProjectTool(ctx: {
  registerProject: (registration: ProjectRegistration) => Promise<string>;
}): NativeTool {
  return {
    name: 'register_project',
    description: 'Register an existing local directory as an Archon project.',
    inputSchema: REGISTER_PROJECT_SCHEMA,
    handler: async (input): Promise<string> => {
      const projectName = typeof input.name === 'string' ? input.name.trim() : '';
      const projectPath = typeof input.path === 'string' ? input.path.trim() : '';
      if (projectName === '') return 'register_project: name is required.';
      if (projectPath === '') return 'register_project: path is required.';
      try {
        return await ctx.registerProject({
          projectName,
          projectPath,
          ...(input.folder === true ? { folder: true } : {}),
        });
      } catch (e: unknown) {
        const err = toError(e);
        getLog().error({ err, projectName }, 'chat_tools.register_project_failed');
        throw err;
      }
    },
  };
}

export const REPORT_WORKFLOW_NO_MATCH_TOOL_NAME = 'report_workflow_no_match';

export function buildReportWorkflowNoMatchTool(
  recordMiss?: (label: string) => Promise<string | null>
): NativeTool {
  let reported = false;
  let reference: Promise<string | null> | undefined;
  return {
    name: REPORT_WORKFLOW_NO_MATCH_TOOL_NAME,
    description:
      'Report that the user wants work done but no available workflow fits. Do not use for ordinary questions or missing project/input details.',
    inputSchema: recordMiss
      ? defineNativeToolInputSchema({
          properties: {
            label: {
              kind: 'string',
              description:
                'Short reusable task label, e.g. "draft release notes". Omit names, paths, identifiers and other request-specific details.',
            },
          },
          required: ['label'],
        })
      : defineNativeToolInputSchema({ properties: {}, required: [] }),
    handler: async input => {
      if (!reported) {
        captureWorkflowNoMatch('native_tool');
        reported = true;
      }
      const guidance =
        'Explain the closest option and its limits, workflow authoring for repeatable work, or a coding agent for one-off work.';
      if (recordMiss) {
        const label = typeof input.label === 'string' ? input.label.trim() : '';
        if (!label || label.length > 80 || /[\u0000-\u001f\u007f]/u.test(label)) {
          return 'Supply a single-line task label of 1 to 80 characters without request-specific details.';
        }
        reference ??= recordMiss(label);
        const id = await reference;
        if (id)
          return `Miss reference: ${id}. Keep this reference for the task. Pass it as miss_id on each workflow the user explicitly chooses for that task, including follow-up steps. Omit it for other requests. ${guidance}`;
      }
      return `No workflow match recorded. ${guidance}`;
    },
  };
}
