/**
 * The credential operations (#6520): set or clear the credential the install or a project
 * spends for a vendor, and list the stored credentials with every default. Each is the
 * implementation of its declaration in `./operator-declarations`; the operator table
 * (`./operator-operations`) holds them, and every surface reaches them through it.
 *
 * Adding, importing and removing a credential stay on `archon ai` and the console: they take
 * a secret, which no chat-callable operation accepts. What a default chooses for a run is
 * `selectCredential`'s (`../credentials/selection`); this module only writes and reads it.
 */
import { z } from 'zod';
import { projectsByKey } from '../db/codebase-project-key';
import type * as namedCredentials from '../db/named-credentials';
import { isConnectableVendor, listConnectableVendors } from '../credentials/catalog';
import { normalizeCredentialVendor } from '../credentials/delivery';
import type { IWorkflowHostStore } from '../workflows/host-store';
import { inputInvalidRefusalSchema, operationOver, refusalSet } from './operation';
import { operatorDeclarations } from './operator-declarations';
import { notPermittedRefusalSchema, recordedActorName } from './run-authorization';
import {
  projectAmbiguousRefusalSchema,
  projectTargetRefusalKinds,
  resolveTargetProject,
  unknownProjectRefusalSchema,
} from './run-target';

/** What the credential operations read and write: the credential store and the projects. */
export type CredentialDeps = {
  credentials: {
    store: Pick<
      typeof namedCredentials,
      'findCredential' | 'listCredentials' | 'listDefaults' | 'setDefault' | 'clearDefault'
    >;
    codebases: Pick<IWorkflowHostStore['codebases'], 'listCodebaseClaims'>;
  };
};

const message = z.string();

export const credentialRefusalSchema = z.discriminatedUnion('code', [
  unknownProjectRefusalSchema,
  projectAmbiguousRefusalSchema,
  /** Only the operator or an admin may set a default. */
  notPermittedRefusalSchema,
  /** No AI vendor has the id `vendor` names. */
  z.object({ code: z.literal('unknown_vendor'), message }),
  /** No credential is stored under `name` for the vendor. */
  z.object({ code: z.literal('unknown_credential'), message }),
  inputInvalidRefusalSchema,
]);
export type CredentialRefusal = z.infer<typeof credentialRefusalSchema>;

export const credentialRefusals = refusalSet({
  name: 'CredentialRefusal',
  schema: credentialRefusalSchema,
  kinds: {
    ...projectTargetRefusalKinds,
    not_permitted: 'forbidden',
    unknown_vendor: 'unknown',
    unknown_credential: 'unknown',
    input_invalid: 'invalid',
  },
  described: {
    unknown: 'No registered project, AI vendor or stored credential matches the one named',
    forbidden: 'Only the operator or an admin may set a credential default',
    invalid: 'The request does not fit: the input does not match, or the project name is ambiguous',
  },
});

const operation = operationOver<CredentialDeps>();
const { refuse } = credentialRefusals;

const CREDENTIAL_OR_CLEAR =
  'Name the credential with name, or clear the default with clear: true: one of the two.';
const credentialScope = { vendor: z.string().min(1), project: z.string().min(1).optional() };

/** `clear: false` says the same as leaving it out, so both forms take a boolean and the rule is one refine. */
export const useCredentialInputSchema = z
  .union(
    [
      z.strictObject({
        ...credentialScope,
        name: z.string().min(1),
        clear: z.boolean().optional(),
      }),
      z.strictObject({ ...credentialScope, clear: z.boolean() }),
    ],
    { error: CREDENTIAL_OR_CLEAR }
  )
  .refine(input => 'name' in input !== (input.clear === true), CREDENTIAL_OR_CLEAR);

const credentialDefaultSchema = z.object({
  vendor: z.string(),
  /** The project the default belongs to; null: the install's. */
  projectKey: z.string().nullable(),
  name: z.string(),
  setBy: z.string(),
  setAt: z.string(),
});

export const useCredentialResultSchema = z.object({
  vendor: z.string(),
  projectKey: z.string().nullable(),
  /** The default now; null when cleared. */
  default: credentialDefaultSchema.nullable(),
  /** The credential the scope spent for the vendor before; null when it had no default. */
  previous: z.string().nullable(),
});

/**
 * Set or clear the credential a scope spends for a vendor. The next run, resume, chat turn or
 * title call in the scope reads it; a running step keeps what it started with.
 */
const credentialUse = operation(operatorDeclarations.credentialUse, {
  input: useCredentialInputSchema,
  result: useCredentialResultSchema,
  refusals: {
    set: credentialRefusals,
    codes: ['unknown_project', 'project_ambiguous', 'unknown_vendor', 'unknown_credential'],
  },
  run: async (deps, input, actor, via) => {
    const { store, codebases } = deps.credentials;
    const vendor = normalizeCredentialVendor(input.vendor);
    if (!isConnectableVendor(vendor))
      return refuse({
        code: 'unknown_vendor',
        message: `No AI vendor '${input.vendor}'. Known: ${listConnectableVendors().join(', ')}.`,
      });
    let projectKey: string | null = null;
    if (input.project !== undefined) {
      const resolved = await resolveTargetProject(codebases, input.project);
      if (!resolved.ok) return refuse(resolved.refusal);
      projectKey = resolved.project.key;
    }
    const previous = (await store.listDefaults()).find(
      entry => entry.vendor === vendor && entry.projectKey === projectKey
    );
    if (!('name' in input)) {
      await store.clearDefault(vendor, projectKey);
      return {
        ok: true,
        result: { vendor, projectKey, default: null, previous: previous?.name ?? null },
      };
    }
    if (!(await store.findCredential(vendor, input.name)))
      return refuse({
        code: 'unknown_credential',
        message: `No ${vendor} credential is stored as '${input.name}'. Pick one credentialList lists (on the CLI: \`archon ${operatorDeclarations.credentialList.cli.command.join(' ')}\`).`,
      });
    const set = await store.setDefault({
      vendor,
      projectKey,
      name: input.name,
      setBy: recordedActorName(actor, via),
    });
    return {
      ok: true,
      result: { vendor, projectKey, default: set, previous: previous?.name ?? null },
    };
  },
});

export const listCredentialsResultSchema = z.object({
  /** Every stored credential, never a value. */
  credentials: z.array(
    z.object({ vendor: z.string(), name: z.string(), kind: z.enum(['api_key', 'oauth']) })
  ),
  /**
   * Every default, the install's (`projectKey` null) and each project's, with the project's
   * name when a registered project has the key, and `missing` when its credential was
   * removed, so the runs it covers refuse.
   */
  defaults: z.array(
    credentialDefaultSchema.extend({ projectName: z.string().nullable(), missing: z.boolean() })
  ),
});

/** The stored credentials and every default; anyone may read them. */
const credentialList = operation(operatorDeclarations.credentialList, {
  input: z.strictObject({}),
  result: listCredentialsResultSchema,
  refusals: { set: credentialRefusals, codes: [] },
  run: async deps => {
    const { store, codebases } = deps.credentials;
    const credentials = await store.listCredentials();
    const projects = projectsByKey(await codebases.listCodebaseClaims());
    const stored = new Set(credentials.map(entry => `${entry.vendor}/${entry.name}`));
    return {
      ok: true,
      result: {
        credentials: credentials.map(({ vendor, name, kind }) => ({ vendor, name, kind })),
        defaults: (await store.listDefaults()).map(entry => ({
          ...entry,
          projectName:
            entry.projectKey === null ? null : (projects.get(entry.projectKey)?.name ?? null),
          missing: !stored.has(`${entry.vendor}/${entry.name}`),
        })),
      },
    };
  },
});

/** The credential operations; each is an entry on the operator table. */
export const credentialOperationEntries = {
  credentialUse,
  credentialList,
} as const;
