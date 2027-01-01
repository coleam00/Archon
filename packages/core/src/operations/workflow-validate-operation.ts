/**
 * Checking a project's workflows (`archon validate workflows --project`): the implementation of
 * its declaration in `./operator-declarations`; the operator table holds it. What is wrong with a
 * workflow is `checkWorkflows`' (`../workflows/validate/check`), which the plain command calls
 * too; this decides which checkout of which project it reads, for whom.
 */
import { stat } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import type { PluginDiscovery } from '@archon/forge/discovery';
import type { UserAiPrefsLayer } from '@archon/workflows/base-ai-profile';
import { workflowCheckReportSchema } from '@archon/workflows/schemas/validation-result';
import { z } from 'zod';
import { loadConfig } from '../config/config-loader';
import { ConfigParseError, InvalidConfigError } from '../config/config-validation';
import type { Codebase } from '../schemas/codebase';
import {
  CheckoutCodebaseAmbiguousError,
  resolveCodebaseForPath,
} from '../services/codebase-checkout-resolver';
import { storedCheckoutProblem } from '../utils/codebase-path';
import type { IWorkflowHostStore } from '../workflows/host-store';
import { readActorAiPrefs } from './execution-user-ai-prefs';
import { operationOver } from './operation';
import { operatorDeclarations } from './operator-declarations';
import { resolveProjectClaim } from './run-target';
import { workflowValidateRefusals } from './workflow-validate-refusal';

export interface WorkflowCheckDeps {
  workflowCheck: {
    codebases: Pick<
      IWorkflowHostStore['codebases'],
      'findCodebaseByDefaultCwd' | 'findCodebaseByPathPrefix' | 'listCodebaseClaims'
    >;
    users: Pick<IWorkflowHostStore['users'], 'findUserByPlatformIdentity'>;
    /** Absent on a store that keeps no preferences. */
    getUserAiPrefs?: (userId: string) => Promise<UserAiPrefsLayer>;
    /** Read afresh for each check, so a plugin installed a moment ago counts. */
    discoverForgePlugins: () => Promise<PluginDiscovery>;
  };
}

const { refuse } = workflowValidateRefusals;

/** The root of the checkout `path` is in, when it is one of `project`'s; else undefined. */
async function checkoutOf(
  codebases: WorkflowCheckDeps['workflowCheck']['codebases'],
  project: Codebase,
  path: string
): Promise<string | undefined> {
  const isDirectory = await stat(path).then(
    found => found.isDirectory(),
    () => false
  );
  if (!isDirectory) return undefined;
  try {
    const { codebase, repoRoot } = await resolveCodebaseForPath(path, codebases);
    return codebase?.id === project.id ? (repoRoot ?? project.default_cwd) : undefined;
  } catch (error) {
    if (error instanceof CheckoutCodebaseAmbiguousError) return undefined;
    throw error;
  }
}

/** Anyone may check a project's workflows. */
const workflowValidate = operationOver<WorkflowCheckDeps>()(operatorDeclarations.workflowValidate, {
  input: z.strictObject({
    project: z.string().min(1).describe('The registered project to check, by id, name or key'),
    workflow: z
      .string()
      .min(1)
      .optional()
      .describe("The one workflow to check; without it, the project's and the Archon home's own"),
    checkout: z
      .string()
      .refine(path => isAbsolute(path), { message: 'must be an absolute path' })
      .optional()
      .describe(
        'The checkout of the project to check, such as a worktree, by its absolute path; without it, the registered one'
      ),
  }),
  result: workflowCheckReportSchema,
  refusals: {
    set: workflowValidateRefusals,
    codes: [
      'unknown_project',
      'project_ambiguous',
      'unknown_checkout',
      'unknown_workflow',
      'config_refused',
    ],
  },
  run: async ({ workflowCheck: deps }, input, actor) => {
    const claim = await resolveProjectClaim(deps.codebases, input.project);
    if (!claim.ok) return refuse(claim.refusal);
    const { project } = claim;
    const problem =
      input.checkout === undefined
        ? await storedCheckoutProblem(project.default_cwd, project.name)
        : null;
    if (problem !== null) return refuse({ code: 'unknown_checkout', message: problem.message });
    const path = input.checkout ?? project.default_cwd;
    const cwd = await checkoutOf(deps.codebases, project, path);
    if (cwd === undefined)
      // One message whether or not the path exists: it is the caller's to name, not ours to probe.
      return refuse({
        code: 'unknown_checkout',
        message: `${path} is no checkout of project ${project.name}. Name its registered checkout or a worktree of it, or leave checkout out.`,
      });
    // Loaded here: the table loads for every operation, and only this one reads definitions.
    const { checkWorkflows } = await import('../workflows/validate/check');
    try {
      const check = await checkWorkflows(
        { cwd, pluginRoot: cwd },
        { name: input.workflow },
        {
          loadConfig,
          projectOf: async () => project,
          userAiPrefs: await readActorAiPrefs(deps, actor),
          discoverForgePlugins: deps.discoverForgePlugins,
        }
      );
      if (check.kind === 'checked') return { ok: true, result: check.report };
      const { suggestions, available, unloaded } = check;
      return refuse({
        code: 'unknown_workflow',
        message: [`Workflow '${String(input.workflow)}' not found.`, ...unloaded].join('\n'),
        suggestions,
        available,
      });
    } catch (error) {
      if (error instanceof ConfigParseError || error instanceof InvalidConfigError)
        return refuse({ code: 'config_refused', message: error.summary });
      throw error;
    }
  },
});

/** The workflow check; an entry on the operator table. */
export const workflowValidateOperationEntries = { workflowValidate } as const;
