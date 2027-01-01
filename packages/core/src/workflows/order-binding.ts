/**
 * Which registered binding, and so which project, takes orders for a repository. A pack's order
 * file names the repository it was applied for (`pack.repository`), and two repositories are the
 * same by the rule registration compares remotes with (`remoteIdentity`).
 */
import { projectKeyForCodebase } from '@archon/paths';
import { shellWord } from '@archon/paths/shell-word';
import type { Codebase } from '../schemas/codebase';
import {
  CheckoutCodebaseAmbiguousError,
  registeredProjectForPath,
} from '../services/codebase-checkout-resolver';
import { remoteIdentity } from '../services/project-registration-identity';
import { installRemoteAliases } from '../services/remote-aliases';
import type { WorkflowHostRecordsReader } from './host-store';
import {
  getTriggersPath,
  type OrderBinding,
  readOrderBindings,
  removeRuleFix,
} from './trigger-files';

/** Why a repository's orders have no one binding to go through. */
export interface NoOrderBinding {
  code: 'unknown_repository' | 'no_order_binding' | 'several_order_bindings' | 'binding_unusable';
  message: string;
}

export type FoundOrderBinding =
  | { ok: true; binding: OrderBinding; project: Pick<Codebase, 'id' | 'name'>; projectKey: string }
  | { ok: false; refusal: NoOrderBinding };

/** The command that removes a registered order file, or brings its pack in step. */
export function orderBindingFix({ file, config }: OrderBinding): string {
  return removeRuleFix({ file, ...config });
}

/**
 * The one registered binding that takes orders for `repo`, with the project its starts run in.
 * Bindings are looked at before projects: a fork's clone is registered under its own remote,
 * while its bindings can name the upstream whose issues it works on.
 */
export async function findOrderBinding(
  repo: { host: string; path: string },
  codebases: WorkflowHostRecordsReader['codebases']
): Promise<FoundOrderBinding> {
  const refused = (code: NoOrderBinding['code'], message: string): FoundOrderBinding => ({
    ok: false,
    refusal: { code, message },
  });
  const named = `${repo.host}/${repo.path}`;
  const remoteAliases = await installRemoteAliases(`https://${named}`);
  const wanted = await remoteIdentity(`https://${named}`, remoteAliases);
  const { bindings, unread } = await readOrderBindings(getTriggersPath());
  const matching: OrderBinding[] = [];
  for (const binding of bindings)
    if (
      (await remoteIdentity(`https://${binding.config.pack.repository}`, remoteAliases)) === wanted
    )
      matching.push(binding);
  const [binding, ...others] = matching;
  if (others.length > 0)
    return refused(
      'several_order_bindings',
      `${String(matching.length)} registered bindings take orders for ${named}, and which one is meant cannot be known. Keep one: ${matching.map(entry => `${entry.file} (on the CLI: ${orderBindingFix(entry)})`).join('; ')}`
    );
  if (binding !== undefined) return withProject(binding, codebases);
  if ((await codebases.findCodebaseByRepoUrl(`https://${named}`)) === null)
    return refused(
      'unknown_repository',
      `No registered project is a checkout of ${named}. Register one with projectAdd (on the CLI: \`archon project add\`).`
    );
  // A file that does not read may be the one meant, so it is named rather than passed over.
  const broken = unread.map(file => ` ${file.reason} (on the CLI: ${file.fix}).`).join('');
  return refused(
    'no_order_binding',
    `No registered binding takes orders for ${named}. A pack whose binding declares \`order\` registers one (on the CLI: \`archon pack bindings <pack> --repo ${named} --apply\`).${broken}`
  );
}

async function withProject(
  binding: OrderBinding,
  codebases: WorkflowHostRecordsReader['codebases']
): Promise<FoundOrderBinding> {
  const { cwd } = binding.config.binding.launch;
  let project: Codebase | null;
  try {
    project = await registeredProjectForPath(cwd, codebases);
  } catch (error) {
    if (!(error instanceof CheckoutCodebaseAmbiguousError)) throw error;
    return { ok: false, refusal: { code: 'binding_unusable', message: error.message } };
  }
  if (project === null)
    return {
      ok: false,
      refusal: {
        code: 'unknown_repository',
        message: `${binding.file} takes orders for ${binding.config.pack.repository}, but its checkout ${cwd} is not a registered project. Register it with projectAdd (on the CLI: \`archon project add --path ${shellWord(cwd)}\`).`,
      },
    };
  return {
    ok: true,
    binding,
    project,
    projectKey: projectKeyForCodebase(project, project.default_cwd),
  };
}
