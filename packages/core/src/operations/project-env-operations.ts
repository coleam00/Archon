/**
 * A project's environment variables: set one, list their names, remove one. Each is the
 * implementation of its declaration in `./operator-declarations`; the operator table holds
 * them. A value only goes in: no result, refusal or log line carries one, and the list reads
 * names alone. Runs read the values through the workflow store.
 */
import { z } from 'zod';
import type * as envVars from '../db/env-vars';
import type { IWorkflowHostStore } from '../workflows/host-store';
import { surfaceUnsupportedRefusals, surfaceUnsupportedRefusalSchema } from './model-surfaces';
import { inputInvalidRefusalSchema, operationOver, refusalSet } from './operation';
import { operatorDeclarations } from './operator-declarations';
import { notPermittedRefusalSchema, notPermittedRefusals } from './run-authorization';
import {
  projectAmbiguousRefusalSchema,
  projectTargetRefusals,
  resolveProjectClaim,
  targetProjectSchema,
  unknownProjectRefusalSchema,
} from './run-target';

/** What the project variable operations read and write: the variables and the projects. */
export type ProjectEnvDeps = {
  projectEnv: {
    store: Pick<
      typeof envVars,
      'listCodebaseEnvVarNames' | 'setCodebaseEnvVar' | 'deleteCodebaseEnvVar'
    >;
    codebases: Pick<IWorkflowHostStore['codebases'], 'listCodebaseClaims'>;
  };
};

export const projectEnvRefusals = refusalSet({
  name: 'ProjectEnvRefusal',
  schema: z.discriminatedUnion('code', [
    unknownProjectRefusalSchema,
    projectAmbiguousRefusalSchema,
    notPermittedRefusalSchema,
    surfaceUnsupportedRefusalSchema,
    z.object({ code: z.literal('unknown_variable'), message: z.string() }),
    inputInvalidRefusalSchema,
  ]),
  byCode: {
    ...projectTargetRefusals,
    ...notPermittedRefusals,
    ...surfaceUnsupportedRefusals,
    unknown_variable: {
      kind: 'unknown',
      meaning: 'The project has no variable with this name.',
    },
  },
});
const { refuse } = projectEnvRefusals;

const operation = operationOver<ProjectEnvDeps>();
const project = z.string().min(1);
const changedSchema = z.object({ project: targetProjectSchema, name: z.string() });

const projectEnvSet = operation(operatorDeclarations.projectEnvSet, {
  input: z.strictObject({
    project,
    name: z
      .string()
      .max(255)
      .regex(
        /^[A-Za-z_][A-Za-z0-9_]*$/,
        'use letters, digits and underscores, and do not start with a digit'
      ),
    // An empty value is most often a failed command's output, which must not replace a secret.
    // No process starts with a NUL byte in its environment, and the error it fails with in a run
    // prints the value in an escaped form that masking misses.
    value: z
      .string()
      .min(1, 'the value is empty')
      .refine(
        value => !value.includes('\0'),
        'the value contains a NUL byte, which no environment variable can hold; is the file binary or UTF-16?'
      ),
  }),
  result: changedSchema,
  refusals: { set: projectEnvRefusals, codes: ['unknown_project', 'project_ambiguous'] },
  run: async (deps, { project: spec, name, value }) => {
    const { store, codebases } = deps.projectEnv;
    const resolved = await resolveProjectClaim(codebases, spec);
    if (!resolved.ok) return refuse(resolved.refusal);
    const { id, name: projectName } = resolved.project;
    await store.setCodebaseEnvVar(id, name, value);
    return { ok: true, result: { project: { id, name: projectName }, name } };
  },
});

const projectEnvList = operation(operatorDeclarations.projectEnvList, {
  input: z.strictObject({ project }),
  result: z.object({ project: targetProjectSchema, names: z.array(z.string()) }),
  refusals: { set: projectEnvRefusals, codes: ['unknown_project', 'project_ambiguous'] },
  run: async (deps, { project: spec }) => {
    const { store, codebases } = deps.projectEnv;
    const resolved = await resolveProjectClaim(codebases, spec);
    if (!resolved.ok) return refuse(resolved.refusal);
    const { id, name } = resolved.project;
    const names = await store.listCodebaseEnvVarNames(id);
    return { ok: true, result: { project: { id, name }, names } };
  },
});

const projectEnvUnset = operation(operatorDeclarations.projectEnvUnset, {
  // Any name: one stored before names were checked can still be removed.
  input: z.strictObject({ project, name: z.string().min(1) }),
  result: changedSchema,
  refusals: {
    set: projectEnvRefusals,
    codes: ['unknown_project', 'project_ambiguous', 'unknown_variable'],
  },
  run: async (deps, { project: spec, name }) => {
    const { store, codebases } = deps.projectEnv;
    const resolved = await resolveProjectClaim(codebases, spec);
    if (!resolved.ok) return refuse(resolved.refusal);
    const { id, name: projectName } = resolved.project;
    if (!(await store.deleteCodebaseEnvVar(id, name)))
      return refuse({
        code: 'unknown_variable',
        message: `Project ${projectName} has no variable '${name}'. ${operatorDeclarations.projectEnvList.name} lists the ones it has (on the CLI: \`archon ${operatorDeclarations.projectEnvList.cli.command.join(' ')}\`).`,
      });
    return { ok: true, result: { project: { id, name: projectName }, name } };
  },
});

/** The project variable operations; entries on the operator table. */
export const projectEnvOperationEntries = {
  projectEnvSet,
  projectEnvList,
  projectEnvUnset,
} as const;
