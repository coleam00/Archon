import type { CredentialStatus, StoredCredentialKind } from '@archon/provider-contract';
import type { CheckResult } from './doctor-check';

/** A stored credential, metadata only. */
interface StoredCredentialRow {
  id: string;
  vendor: string;
  name: string;
  kind: StoredCredentialKind;
}

/** What the install spends for a vendor outside any project (`selectCredential`). */
type InstallSelection =
  { state: 'named'; name: string } | { state: 'native' } | { state: 'refused'; message: string };

export interface ProviderDeps {
  listCredentials: () => Promise<StoredCredentialRow[]>;
  getCredentialStatus: (id: string) => Promise<CredentialStatus>;
  selectCredential: (vendor: string, projectKey: null) => Promise<InstallSelection>;
}

/** One line for a stored credential: its state, and what to do when it fails. */
function describeStoredCredential(row: StoredCredentialRow, status: CredentialStatus): string {
  const name = `${row.vendor}/${row.name} (${row.kind})`;
  const restore =
    row.kind === 'oauth'
      ? `archon ai login ${row.vendor} --name ${row.name}`
      : `archon ai key set ${row.vendor} --name ${row.name}`;
  switch (status.state) {
    case 'usable':
      return `${name}: usable`;
    case 'not_connected':
      return `${name}: no longer stored`;
    case 'not_checked':
      return `${name}: not checked`;
    case 'unusable':
      return `${name}: cannot be used. Store it again: ${restore}. Cause: ${status.evidence}`;
    case 'check_failed':
      return `${name}: could not be verified. If it persists, store it again: ${restore}. Cause: ${status.evidence}`;
  }
}

/** One line for what the install spends for a vendor. */
function describeSelection(vendor: string, selection: InstallSelection): string {
  switch (selection.state) {
    case 'named':
      return `${vendor}: the install spends '${selection.name}'`;
    case 'native':
      return `${vendor}: the install uses the provider's own login`;
    case 'refused':
      return `${vendor}: runs refuse. ${selection.message}`;
  }
}

/**
 * Check every AI credential the install stores, the way a run would use it: decrypt, and
 * refresh an expired OAuth grant. A rotation is saved only while the original credential
 * remains stored. Then report, per vendor, which one the install spends outside any project.
 * Fails when a credential cannot be used or a vendor's runs refuse, and warns when one could
 * not be verified. Skips when nothing is stored or the database cannot be read, so a DB
 * hiccup does not make `archon doctor` exit non-zero.
 */
export async function checkConnectedProviders(
  // Injected so tests can drive every branch without the dynamic @archon/core import.
  loadDeps: () => Promise<ProviderDeps> = loadProviderDeps
): Promise<CheckResult> {
  const label = 'AI credentials';
  let deps: ProviderDeps;
  try {
    deps = await loadDeps();
  } catch (err) {
    return {
      label,
      status: 'skip',
      message: `could not load credential module: ${(err as Error).message}`,
    };
  }
  let checked: { row: StoredCredentialRow; status: CredentialStatus }[];
  let selections: { vendor: string; selection: InstallSelection }[];
  try {
    const rows = await deps.listCredentials();
    if (rows.length === 0) {
      return {
        label,
        status: 'skip',
        message:
          'none stored — run: archon ai login <vendor> --name <name>  or  archon ai key set <vendor> --name <name>',
      };
    }
    checked = await Promise.all(
      rows.map(async row => ({ row, status: await deps.getCredentialStatus(row.id) }))
    );
    selections = await Promise.all(
      [...new Set(rows.map(row => row.vendor))].map(async vendor => ({
        vendor,
        selection: await deps.selectCredential(vendor, null),
      }))
    );
  } catch (err) {
    return {
      label,
      status: 'skip',
      message: `could not read credentials: ${(err as Error).message}`,
    };
  }
  const states = checked.map(c => c.status.state);
  const status =
    states.includes('unusable') || selections.some(s => s.selection.state === 'refused')
      ? 'fail'
      : states.includes('check_failed')
        ? 'warn'
        : 'pass';
  const lines = [
    ...checked.map(c => describeStoredCredential(c.row, c.status)),
    ...selections.map(s => describeSelection(s.vendor, s.selection)),
  ].map(line => `\n    ${line}`);
  return { label, status, message: `${checked.length} stored${lines.join('')}` };
}

export async function loadProviderDeps(): Promise<ProviderDeps> {
  // Lazy imports so doctor doesn't pull the full @archon/core graph for an
  // unrelated check.
  const [{ listCredentials, selectCredential }, { cliWriters }] = await Promise.all([
    import('@archon/core'),
    import('../utils/cli-writers'),
  ]);
  return {
    listCredentials,
    getCredentialStatus: cliWriters.getCredentialStatus,
    selectCredential,
  };
}
