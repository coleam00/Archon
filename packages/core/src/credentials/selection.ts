/**
 * Which credential a project spends for a vendor (#6520). The one owner of that choice: a
 * workflow run at each start and resume, a chat turn, a title call, a model listing,
 * `archon doctor`, and the usage-limit hold and due list (`readCredentialChoices`) all read it
 * here, and none chooses by the user who asked.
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
import { projectKeyForCodebase, storageKeyToRecord } from '@archon/paths/archon-paths';
import { PROJECT_KEY_COLUMNS, type ProjectKeyRow } from '../db/codebase-project-key';
import { getCodebase } from '../db/codebases';
import {
  listCredentials,
  listDefaults,
  type CredentialDefault,
  type NamedCredential,
} from '../db/named-credentials';
import type { TransactionQuery } from '../db/resource-slots';
import {
  NO_STORED_CREDENTIALS,
  type CredentialChoiceReader,
} from '@archon/workflows/provider-usage-limits';
import { createLogger } from '@archon/paths';
import { credentialUseCommand } from '@archon/workflows/credential-switch';
import { normalizeCredentialVendor } from './delivery';

let cachedLog: ReturnType<typeof createLogger> | undefined;
function getLog(): ReturnType<typeof createLogger> {
  if (!cachedLog) cachedLog = createLogger('credentials.selection');
  return cachedLog;
}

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
  | {
      state: 'refused';
      vendor: string;
      scope: CredentialScope;
      message: string;
      /** The CLI command that sets another default, which `message` names. */
      fixes: readonly string[];
    };

/** What the choice reads: every stored credential's metadata and every default. No secret. */
interface CredentialSnapshot {
  credentials: readonly NamedCredential[];
  defaults: readonly Pick<CredentialDefault, 'vendor' | 'projectKey' | 'name'>[];
}

export async function selectCredential(
  vendorId: string,
  projectKey: string | null
): Promise<CredentialSelection> {
  return chooseCredential(await readCredentialSnapshot(), vendorId, projectKey);
}

/** The selection rule itself, over one snapshot, so a transaction's read applies it too. */
function chooseCredential(
  snapshot: CredentialSnapshot,
  vendorId: string,
  projectKey: string | null
): CredentialSelection {
  const vendor = normalizeCredentialVendor(vendorId);
  const defaultOf = (key: string | null): string | undefined =>
    snapshot.defaults.find(entry => entry.vendor === vendor && entry.projectKey === key)?.name;
  const projectDefault = projectKey === null ? undefined : defaultOf(projectKey);
  if (projectDefault !== undefined) return named(snapshot, vendor, projectDefault, 'project');
  const installDefault = defaultOf(null);
  if (installDefault !== undefined) return named(snapshot, vendor, installDefault, 'install');
  if (snapshot.credentials.some(entry => entry.vendor === vendor)) {
    const command = credentialUseCommand(vendor, 'install');
    return {
      state: 'refused',
      vendor,
      scope: 'install',
      message:
        `No default ${vendor} credential is set for ${projectKey === null ? 'the install' : 'this project or the install'}. ` +
        `Set one with credentialUse (on the CLI: \`${command}\`).`,
      fixes: [command],
    };
  }
  return { state: 'native', vendor };
}

function named(
  snapshot: CredentialSnapshot,
  vendor: string,
  name: string,
  scope: CredentialScope
): CredentialSelection {
  const credential = snapshot.credentials.find(
    entry => entry.vendor === vendor && entry.name === name
  );
  if (credential) {
    return { state: 'named', vendor, name, scope, id: credential.id, kind: credential.kind };
  }
  const command = credentialUseCommand(vendor, scope);
  return {
    state: 'refused',
    vendor,
    scope,
    message:
      `The ${scope === 'project' ? "project's" : "install's"} default ${vendor} credential '${name}' no longer exists. ` +
      `Store it again, or set another with credentialUse (on the CLI: \`${command}\`).`,
    fixes: [command],
  };
}

async function readCredentialSnapshot(query?: TransactionQuery): Promise<CredentialSnapshot> {
  return { credentials: await listCredentials(query), defaults: await listDefaults(query) };
}

/**
 * What the defaults choose for each project and vendor, read once in `query` (a transaction's,
 * so admission decides on one snapshot): the usage-limit hold and the due list compare a
 * limit's credential with it (`provider-usage-limits.ts`). A run whose codebase is gone, or
 * whose project key cannot be derived, reads as refused: which credential it would spend is
 * unknown, so a limit keeps holding it until its reset rather than being released.
 */
export async function readCredentialChoices(
  query: TransactionQuery
): Promise<CredentialChoiceReader> {
  const snapshot = await readCredentialSnapshot(query);
  // Nothing stored and nothing chosen: every project spends the provider's own login.
  if (snapshot.credentials.length === 0 && snapshot.defaults.length === 0)
    return NO_STORED_CREDENTIALS;
  const codebases = await query<ProjectKeyRow & { id: string }>(
    `SELECT id, ${PROJECT_KEY_COLUMNS} FROM remote_agent_codebases`
  );
  const projectKeys = new Map<string, string | undefined>();
  for (const row of codebases.rows) {
    let key: string | undefined;
    try {
      key = storageKeyToRecord(row) ?? undefined;
    } catch (error) {
      getLog().warn(
        { err: error, codebaseId: String(row.id) },
        'credential.project_key_unreadable'
      );
    }
    projectKeys.set(String(row.id), key);
  }
  return (codebaseId, vendor) => {
    const projectKey = codebaseId === null ? null : projectKeys.get(codebaseId);
    if (projectKey === undefined) return { kind: 'refused' };
    const selection = chooseCredential(snapshot, vendor, projectKey);
    switch (selection.state) {
      case 'named':
        return { kind: 'named', name: selection.name };
      case 'native':
        return { kind: 'native' };
      case 'refused':
        return { kind: 'refused' };
    }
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
  const snapshot = await readCredentialSnapshot();
  const vendors = new Set(snapshot.credentials.map(entry => entry.vendor));
  return [...vendors]
    .map(vendor => chooseCredential(snapshot, vendor, null))
    .flatMap(selection =>
      selection.state === 'named' ? [{ provider: selection.vendor, kind: selection.kind }] : []
    );
}
