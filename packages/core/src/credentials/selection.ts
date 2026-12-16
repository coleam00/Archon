/**
 * Which credential a project spends for a vendor (#6520). The one owner of that choice: a
 * workflow run at each start and resume, a chat turn, a title call, a model listing and
 * `archon doctor` all read it here, and none chooses by the user who asked.
 *
 * For a vendor, in order:
 * - the project has a default: that credential, or a refusal when it no longer exists;
 * - else the install has a default: that credential, or a refusal when it no longer exists;
 * - else the install stores a credential for the vendor: a refusal, as none was chosen;
 * - else `native`: the provider's own login or env, as before any credential was stored.
 *
 * A project's default never falls back to the install's, and nothing here falls back to
 * another credential: a refusal names the vendor, the missing credential and the operation
 * that sets a default.
 */
import type { StoredCredentialKind } from '@archon/provider-contract';
import { projectKeyForCodebase } from '@archon/paths/archon-paths';
import { getCodebase } from '../db/codebases';
import {
  findCredential,
  findDefault,
  hasCredentialFor,
  listCredentials,
} from '../db/named-credentials';
import { operatorDeclarations } from '../operations/operator-declarations';
import { normalizeCredentialVendor } from './delivery';

export type CredentialScope = 'project' | 'install';

export type CredentialSelection =
  | {
      state: 'named';
      vendor: string;
      name: string;
      scope: CredentialScope;
      id: string;
      kind: StoredCredentialKind;
    }
  | { state: 'native'; vendor: string }
  | { state: 'refused'; vendor: string; scope: CredentialScope; message: string };

/**
 * The command that sets `vendor`'s default, from `credentialUse`'s own declaration, so a
 * refusal never quotes a command that drifted from the one the CLI takes. A refusal any surface
 * may show names the operation and labels this as its CLI spelling.
 */
export function credentialUseCommand(vendor: string, scope: CredentialScope): string {
  const { command } = operatorDeclarations.credentialUse.cli;
  const project = scope === 'project' ? ' --project <id|name|key>' : '';
  return `archon ${command.join(' ')} --vendor ${vendor} --name <name>${project}`;
}

export async function selectCredential(
  vendorId: string,
  projectKey: string | null
): Promise<CredentialSelection> {
  const vendor = normalizeCredentialVendor(vendorId);
  if (projectKey !== null) {
    const projectDefault = await findDefault(vendor, projectKey);
    if (projectDefault) return named(vendor, projectDefault.name, 'project');
  }
  const installDefault = await findDefault(vendor, null);
  if (installDefault) return named(vendor, installDefault.name, 'install');
  if (await hasCredentialFor(vendor)) {
    return {
      state: 'refused',
      vendor,
      scope: 'install',
      message:
        `No default ${vendor} credential is set for ${projectKey === null ? 'the install' : 'this project or the install'}. ` +
        `Set one with credentialUse (on the CLI: \`${credentialUseCommand(vendor, 'install')}\`).`,
    };
  }
  return { state: 'native', vendor };
}

async function named(
  vendor: string,
  name: string,
  scope: CredentialScope
): Promise<CredentialSelection> {
  const credential = await findCredential(vendor, name);
  if (credential) {
    return { state: 'named', vendor, name, scope, id: credential.id, kind: credential.kind };
  }
  return {
    state: 'refused',
    vendor,
    scope,
    message:
      `The ${scope === 'project' ? "project's" : "install's"} default ${vendor} credential '${name}' no longer exists. ` +
      `Store it again, or set another with credentialUse (on the CLI: \`${credentialUseCommand(vendor, scope)}\`).`,
  };
}

/** The project key credential selection uses for a codebase; null without one. */
export async function projectKeyOfCodebase(
  codebaseId: string | null | undefined
): Promise<string | null> {
  if (!codebaseId) return null;
  const codebase = await getCodebase(codebaseId);
  if (!codebase) throw new Error(`Codebase ${codebaseId} not found for credential selection.`);
  return projectKeyForCodebase(codebase, codebase.default_cwd);
}

/**
 * Per vendor the install stores a credential for, the kind of the one it spends outside any
 * project; a vendor whose selection refuses has none. What the agent credential matrix
 * (`buildAgentCredentialMatrix`) reads as the install's connection.
 */
export async function installCredentialKinds(): Promise<
  { provider: string; kind: StoredCredentialKind }[]
> {
  const vendors = new Set((await listCredentials()).map(entry => entry.vendor));
  const selected = await Promise.all([...vendors].map(vendor => selectCredential(vendor, null)));
  return selected.flatMap(selection =>
    selection.state === 'named' ? [{ provider: selection.vendor, kind: selection.kind }] : []
  );
}
