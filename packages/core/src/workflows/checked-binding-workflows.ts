/**
 * The workflows a check of a binding reads, by the rule its start reads them by
 * (`definition-source.ts`), or why no start of it can read them, with the fix for its file.
 */
import { redactKnownSecrets } from '@archon/paths/credential-redaction';
import type { WorkflowConfig } from '@archon/workflows/deps';
import type { ResourceStartBindingIntent } from '@archon/workflows/schemas/resource-start';
import type { WorkflowLoadResult } from '@archon/workflows/schemas/workflow';
import { type BindingRefusal, bindingRefusal, refusalText } from './binding-acceptance';
import { insideGit } from './checkout-definitions';
import {
  type BindingDefinitionsDeps,
  bindingDefinitionsPlan,
  type BindingLaunch,
  DefinitionSourceError,
  type DefinitionsProject,
  isConfigFault,
  readBindingDefinitions,
  readOnce,
  withBasePackSettings,
  withLayeredDefinitions,
} from './definition-source';
import {
  type RemoteReadIdentity,
  remoteReadIdentity,
  remoteWasUnreadable,
  unreadableRemoteFix,
} from './remote-read';
import type { OnBindingFile } from './trigger-files';
import { ruleFix } from './trigger-fixes';

/** What `discoverBindingWorkflows` reads of a file and its binding. */
type CheckedBinding = Pick<OnBindingFile, 'file' | 'pack'> & {
  binding: Pick<ResourceStartBindingIntent, 'runAsUserId'> & {
    launch: BindingLaunch & Pick<ResourceStartBindingIntent['launch'], 'cwd' | 'workflowName'>;
  };
};

type BindingDefinitions = { discovered: WorkflowLoadResult; config: () => Promise<WorkflowConfig> };

/**
 * The workflows a binding's start would run, discovered by {@link bindingDefinitionsPlan}:
 * the binding's base, else the registered project's default branch, as fetched now by the
 * binding's run-as user, with the checkout's uncommitted changes on top. An explicit source
 * is read as it is, and its run's pack settings are composed as the start composes them.
 * `config` is the project config that start reads (`preparedSourceConfigRoot`): a base's, else
 * the launch checkout's, also beside an explicit source. It is read when called, but for a base.
 *
 * A binding its starts refuse (`bindingRefusal`) comes back refused before anything is read, so
 * no one is told to give an unknown run-as user access to the remote.
 *
 * A checkout outside git with no registered project is read as it is. When the base
 * cannot be composed and the workflow the binding starts pins itself in place, the
 * checkout is read as it is, as its start reads it. Any other composition failure comes
 * back refused with the error's own fix, as does a run-as identity that cannot be resolved or a
 * config file that does not read; nothing falls back to the checkout or to the credential of the
 * process that checks. The refusal's problem ends with its fix, for the readers that print only
 * problems.
 */
export async function discoverBindingWorkflows(
  file: CheckedBinding,
  deps: BindingDefinitionsDeps
): Promise<BindingDefinitions | { refused: BindingRefusal }> {
  const refusal = await bindingRefusal(file.binding, deps.isKnownUser, file);
  if (refusal !== null) return { refused: refusal };
  try {
    return await readCheckedBinding(file.binding, deps);
  } catch (error) {
    if (!(error instanceof DefinitionSourceError)) throw error;
    // A check has no item, so no landing branch: a base its start named is the file's own. The
    // fix is chosen here because bindings with the same base share one failed read (`readOnce`).
    const fix =
      error.missingBase === 'start'
        ? `create the branch, or ${ruleFix(file, 'set binding.launch.isolation.baseOverride to a branch that exists')}`
        : error.fix;
    return { refused: { problem: refusalText({ problem: error.problem, fix }), fix } };
  }
}

/** `discoverBindingWorkflows` for a binding whose starts are not refused outright. */
async function readCheckedBinding(
  { runAsUserId, launch }: CheckedBinding['binding'],
  deps: BindingDefinitionsDeps
): Promise<BindingDefinitions> {
  const discover = async (root: string): Promise<WorkflowLoadResult> => {
    const { discoverWorkflowsWithConfig } = await import('@archon/workflows/workflow-discovery');
    try {
      return await discoverWorkflowsWithConfig(root, deps.loadConfig);
    } catch (error) {
      if (!isConfigFault(error)) throw error;
      // Refuses this binding, so that one broken file does not end the check of every other.
      throw new DefinitionSourceError(
        {
          problem: `Cannot read the workflows in ${root}: ${error.message}`,
          fix: 'correct the config file the problem names, then check again',
        },
        { cause: error }
      );
    }
  };
  const discoverOnce = (root: string): Promise<WorkflowLoadResult> =>
    readOnce(deps, `directory:${root}`, () => discover(root));
  const asItIsIn = async (root: string): Promise<BindingDefinitions> => ({
    discovered: await discoverOnce(root),
    config: () => deps.loadConfig(launch.cwd),
  });
  const project = await deps.projectOf(launch.cwd);
  if (!project && !(await readOnce(deps, `git:${launch.cwd}`, () => insideGit(launch.cwd))))
    return await asItIsIn(launch.discoveryCwd ?? launch.cwd);
  const plan = bindingDefinitionsPlan(launch, launch.cwd, project, undefined);
  const fromCheckout = (): Promise<BindingDefinitions> =>
    asItIsIn(plan.kind === 'directory' ? plan.root : launch.cwd);
  const layers = plan.kind === 'directory' ? plan.settings : plan.input;
  if (layers === undefined) return await fromCheckout();
  // Resolved before the read, as the start does, so a failure never reaches the fallback to
  // the checkout.
  let identity: RemoteReadIdentity;
  try {
    identity = await runAsIdentity(project, runAsUserId, deps);
  } catch (error) {
    throw new DefinitionSourceError(
      {
        problem: `The GitHub credential to read the base branch as run-as user '${runAsUserId}' could not be resolved: ${redactKnownSecrets((error as Error).message)}`,
        fix: 'settle what kept the GitHub credential from being resolved, then check again',
      },
      { cause: error }
    );
  }
  // `none` is the install's own access, the same for every user. The key holds no credential.
  const readsAs = identity.user === 'none' ? null : runAsUserId;
  const input = { ...layers, remoteIdentity: async () => identity };
  const layersKey = JSON.stringify([layers, readsAs]);
  const fromBase = async (): Promise<BindingDefinitions> => {
    if (plan.kind === 'base')
      return await readOnce(deps, `base:${layersKey}`, () =>
        withLayeredDefinitions(input, async ({ root }) => {
          // Discovery reads the same config first and refuses one that does not read.
          const discovered = await discover(root);
          const config = await deps.loadConfig(root);
          return { discovered, config: async () => config };
        })
      );
    // The start freezes the project's settings beside this source, so it is refused when they
    // cannot be composed.
    await readOnce(deps, `settings:${layersKey}`, () =>
      withBasePackSettings(input, async () => undefined)
    );
    return await fromCheckout();
  };
  try {
    return await readBindingDefinitions(launch, fromBase, fromCheckout);
  } catch (error) {
    if (!(error instanceof DefinitionSourceError) || !remoteWasUnreadable(error)) throw error;
    throw new DefinitionSourceError(
      { problem: error.problem, fix: unreadableRemoteFix(identity, runAsUserId) },
      { cause: error }
    );
  }
}

/** Who a start of a binding in `project` reads its remote as, resolved once per operation. */
function runAsIdentity(
  project: DefinitionsProject | null,
  runAsUserId: string,
  deps: BindingDefinitionsDeps
): Promise<RemoteReadIdentity> {
  return readOnce(
    deps,
    `identity:${JSON.stringify([project?.id ?? null, runAsUserId])}`,
    async () => {
      const github = await readOnce(deps, 'github', async () => deps.githubDeps());
      return remoteReadIdentity(github, project, runAsUserId);
    }
  );
}
