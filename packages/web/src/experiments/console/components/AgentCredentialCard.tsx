import { useState, type ReactElement } from 'react';
import * as skill from '../skills';
import type {
  AgentCredentialStatus,
  AgentCredentials,
  CredentialStatus,
  StoredCredentialList,
} from '../skills';
import { invalidate } from '../store/cache';
import { K } from '../store/keys';
import {
  agentReadiness,
  filterCredentials,
  nativeCheckVerdict,
  splitPiCredentials,
  unconsumedConnectionNote,
  vendorCredentials,
  type AgentReadinessState,
  type VendorCredentials,
} from '../lib/agent-status';
import { useCancelledRef } from '../lib/use-cancelled-ref';
import { SubscriptionLoginFlow } from './SubscriptionLoginFlow';
import { INPUT_CLASS } from './SettingsFormPrimitives';

const GHOST_BUTTON =
  'shrink-0 rounded border border-border px-2.5 py-1 text-console-11 text-text-secondary transition-colors hover:border-border-bright hover:text-text-primary disabled:opacity-40';
const BRAND_BUTTON =
  'brand-bar shrink-0 rounded px-3 py-1 text-console-11 font-medium text-white transition-all hover:brightness-110 disabled:opacity-40';

// "Not checked" is not a warning: the agent may well be signed in natively.
const DOT_CLASS: Record<AgentReadinessState, string> = {
  ready: 'bg-success',
  'not-checked': 'bg-accent-bright',
  dynamic: 'bg-text-tertiary',
};

const READINESS_TEXT: Record<AgentReadinessState, string> = {
  ready: 'text-success',
  'not-checked': 'text-accent-bright',
  dynamic: 'text-text-tertiary',
};

const VERDICT_TEXT: Record<CredentialStatus['state'], string> = {
  usable: 'text-success',
  not_connected: 'text-warning',
  unusable: 'text-warning',
  check_failed: 'text-text-tertiary',
  not_checked: 'text-text-tertiary',
};

/** Human description of an ambient chain's source for the status-only rows. */
function ambientSource(vendor: string): string {
  if (vendor === 'amazon-bedrock') return 'AWS env';
  if (vendor === 'google-vertex') return 'gcloud env';
  return 'env';
}

/** The inline flow open on a card: add an API key or a subscription login for one vendor. */
interface AddFlow {
  vendor: string;
  mode: 'key' | 'login';
}

/**
 * One agent card for the Settings → Agents panel (#1956). Renders the agent's
 * credential surface from the grouped GET /api/auth/providers matrix, with the
 * install's named credentials (GET /api/credential/list) under each vendor:
 * - static single-credential agents (Claude/Codex): all rows inline;
 * - Pi: rows for backends with a stored credential or install env + a searchable
 *   "Add backend…" picker over the rest, ambient chains as status-only rows at the bottom;
 * - dynamic agents: no rows; the agent resolves its credentials at runtime.
 *
 * Credentials belong to the install, keyed by vendor, so two agents of one vendor (Claude
 * and Pi's Anthropic row) show the same list. `manage` is false unless the caller is the
 * operator or an admin: the cards then show status only, and every add, remove and
 * default control hides.
 */
export function AgentCredentialCard({
  agent,
  stored,
  manage,
  piModelCounts,
}: {
  agent: AgentCredentials;
  stored: StoredCredentialList;
  manage: boolean;
  piModelCounts: Map<string, number>;
}): ReactElement {
  const [message, setMessage] = useState<string | null>(null);
  // At most one inline add flow open per card.
  const [adding, setAdding] = useState<AddFlow | null>(null);
  // `vendor/name` of the stored credential whose action is in flight.
  const [busy, setBusy] = useState<string | null>(null);
  // The agent's own login check, run on request; the listing never runs it.
  const [checking, setChecking] = useState(false);
  const [verdict, setVerdict] = useState<CredentialStatus | null>(null);

  // Guards only the card's own async actions. AddKeyForm carries its own ref — its
  // lifetime is shorter than the card's (it unmounts when the inline flow closes).
  const cancelledRef = useCancelledRef();

  /** Run one stored-credential action, then refetch the matrix and the list. */
  const act = async (id: string, action: () => Promise<unknown>): Promise<void> => {
    setBusy(id);
    setMessage(null);
    try {
      await action();
      // Invalidation only touches the cache Map (no React state), so it is
      // unmount-safe — never gate it behind the cancelled guard, or a
      // mid-flight unmount leaves stale credential state in the cache (I1).
      invalidate(K.providerConnections);
    } catch (e: unknown) {
      if (cancelledRef.current) return;
      setMessage(e instanceof Error ? e.message : 'The change failed.');
    } finally {
      if (!cancelledRef.current) setBusy(null);
    }
  };

  const checkNativeLogin = async (): Promise<void> => {
    setChecking(true);
    setMessage(null);
    // A new check replaces the last answer; a failed one must not leave it on screen.
    setVerdict(null);
    try {
      const status = await skill.checkAgentCredential(agent.id);
      if (cancelledRef.current) return;
      setVerdict(status);
    } catch (e: unknown) {
      if (cancelledRef.current) return;
      setMessage(e instanceof Error ? e.message : 'Check failed.');
    } finally {
      if (!cancelledRef.current) setChecking(false);
    }
  };

  const readiness = agentReadiness(agent);
  const isMultiBackend = agent.catalog === 'static' && agent.credentials.length > 1;
  const groups = isMultiBackend
    ? splitPiCredentials(agent, new Set(stored.credentials.map(c => c.vendor)))
    : null;
  const inlineRows = groups ? groups.active : agent.credentials;
  // The picker-selected backend (no stored credential yet) whose add flow is open.
  const pickedAddable =
    groups && adding !== null ? groups.addable.find(c => c.vendor === adding.vendor) : undefined;

  const row = (cred: AgentCredentialStatus): ReactElement => (
    <CredentialRow
      key={cred.vendor}
      cred={cred}
      vendor={vendorCredentials(stored, cred.vendor)}
      manage={manage}
      adding={adding?.vendor === cred.vendor ? adding.mode : null}
      busy={busy}
      // Model counts come from the Pi catalog — only meaningful on the
      // multi-backend (Pi) card, not for e.g. the Claude card's 'anthropic' row.
      modelCount={isMultiBackend ? piModelCounts.get(cred.vendor) : undefined}
      onAdd={mode => {
        setAdding(mode === null ? null : { vendor: cred.vendor, mode });
      }}
      onUse={name =>
        void act(`${cred.vendor}/${name ?? ''}`, () =>
          skill.setInstallCredentialDefault(cred.vendor, name)
        )
      }
      onRemove={name =>
        void act(`${cred.vendor}/${name}`, () => skill.deleteProviderKey(cred.vendor, name))
      }
    />
  );

  const renderStaticCredentials = (): ReactElement => (
    <>
      {inlineRows.length > 0 ? (
        <div className="flex flex-col gap-2">{inlineRows.map(row)}</div>
      ) : isMultiBackend ? (
        <p className="text-console-12 text-text-tertiary">No backends connected yet.</p>
      ) : null}

      {groups && manage ? (
        <BackendPicker
          addable={groups.addable}
          modelCounts={piModelCounts}
          onPick={vendor => {
            setAdding({ vendor, mode: 'key' });
          }}
        />
      ) : null}

      {pickedAddable ? row(pickedAddable) : null}

      {groups && groups.ambient.length > 0 ? (
        <div className="flex flex-col gap-1.5 border-t border-border pt-2.5">
          {groups.ambient.map(cred => (
            <div
              key={cred.vendor}
              className="flex items-center justify-between gap-3 px-1 text-console-12"
            >
              <span className="text-text-secondary">
                {cred.displayName}{' '}
                <span className="font-mono text-console-10 text-text-tertiary">{cred.vendor}</span>
              </span>
              {cred.ambientConfigured === true ? (
                <span className="font-mono text-console-11 text-success">
                  configured via {ambientSource(cred.vendor)}
                </span>
              ) : (
                <span className="font-mono text-console-11 text-text-tertiary">not detected</span>
              )}
            </div>
          ))}
        </div>
      ) : null}
    </>
  );

  return (
    <div className="flex flex-col gap-2.5 rounded-xl border border-border bg-surface-elevated p-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="flex items-baseline gap-2">
          <span className="text-console-14 font-bold text-text-primary">{agent.displayName}</span>
          <span className="font-mono text-console-11 text-text-tertiary">{agent.id}</span>
        </span>
        <span
          className={`flex items-center gap-1.5 font-mono text-console-11 ${READINESS_TEXT[readiness.state]}`}
        >
          <span
            aria-hidden
            className={`h-1.75 w-1.75 rounded-full ${DOT_CLASS[readiness.state]}`}
          />
          {readiness.detail}
          {readiness.state === 'not-checked' ? (
            <button
              type="button"
              onClick={() => void checkNativeLogin()}
              disabled={checking}
              className={GHOST_BUTTON}
            >
              {checking ? 'Checking…' : 'Check'}
            </button>
          ) : null}
        </span>
      </div>

      {readiness.state === 'not-checked' && verdict !== null ? (
        <p className={`font-mono text-console-11 ${VERDICT_TEXT[verdict.state]}`}>
          {nativeCheckVerdict(verdict)}
        </p>
      ) : null}

      {agent.catalog === 'dynamic' ? (
        <p className="text-console-12 text-text-tertiary">
          This agent resolves its credentials at runtime; Archon stores none for it.
        </p>
      ) : (
        renderStaticCredentials()
      )}

      {message !== null ? <p className="font-mono text-console-11 text-error">{message}</p> : null}
    </div>
  );
}

/**
 * One vendor row: display name + muted vendor id and what the install spends for it, the
 * add-key / login affordances, then the vendor's stored credentials by name and the
 * inline add flow.
 */
interface CredentialRowProps {
  cred: AgentCredentialStatus;
  vendor: VendorCredentials;
  manage: boolean;
  /** The add flow open on this row, or null. */
  adding: AddFlow['mode'] | null;
  /** `vendor/name` of the stored credential whose action is in flight. */
  busy: string | null;
  modelCount: number | undefined;
  onAdd: (mode: AddFlow['mode'] | null) => void;
  /** Set the install default to `name`, or clear it with null. */
  onUse: (name: string | null) => void;
  onRemove: (name: string) => void;
}

function CredentialRow(props: CredentialRowProps): ReactElement {
  const { cred, vendor, manage, adding, onAdd } = props;
  // Deliberate gating asymmetry: adding a key derives from the declared `kinds`, but login
  // uses `subscriptionAvailable` — the server-evaluated runtime gate (it can disable a
  // declared 'subscription' kind, as it did for Codex until #1924).
  const canAddKey = manage && cred.kinds.includes('api_key');
  const canLogin = manage && cred.subscriptionAvailable;
  return (
    <div className="flex flex-col gap-2">
      <div className="flex flex-wrap items-center justify-between gap-3 rounded border border-border bg-surface-inset px-3 py-2 text-console-12">
        <CredentialIdentity cred={cred} vendor={vendor} modelCount={props.modelCount} />
        <span className="flex shrink-0 items-center gap-2">
          {canLogin ? (
            <button
              type="button"
              onClick={() => {
                onAdd(adding === 'login' ? null : 'login');
              }}
              className={BRAND_BUTTON}
            >
              {adding === 'login' ? 'Cancel' : 'Login'}
            </button>
          ) : null}
          {canAddKey ? (
            <button
              type="button"
              onClick={() => {
                onAdd(adding === 'key' ? null : 'key');
              }}
              className={GHOST_BUTTON}
            >
              {adding === 'key' ? 'Cancel' : 'Add key'}
            </button>
          ) : null}
        </span>
      </div>
      <StoredCredentials {...props} />
      {adding !== null ? (
        <AddCredentialForm
          cred={cred}
          mode={adding}
          onDone={() => {
            onAdd(null);
          }}
        />
      ) : null}
    </div>
  );
}

function CredentialIdentity({
  cred,
  vendor,
  modelCount,
}: Pick<CredentialRowProps, 'cred' | 'vendor' | 'modelCount'>): ReactElement {
  const unconsumedNote = unconsumedConnectionNote(cred);
  const spends = vendor.installDefault;
  return (
    <span className="flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-0.5">
      <span className="font-medium text-text-primary">{cred.displayName}</span>
      <span className="font-mono text-console-10 text-text-tertiary">{cred.vendor}</span>
      {vendor.refusal !== null ? (
        <span className="font-mono text-console-11 text-warning">{vendor.refusal}</span>
      ) : unconsumedNote !== null ? (
        <span className="font-mono text-console-11 text-text-tertiary">{unconsumedNote}</span>
      ) : spends !== null ? (
        <span className="font-mono text-console-11 text-success">
          spends &apos;{spends.name}&apos; (install default)
        </span>
      ) : null}
      {cred.installEnv ? (
        <span className="rounded-full border border-border px-2 py-px font-mono text-console-10 text-text-tertiary">
          using install env
        </span>
      ) : null}
      {modelCount !== undefined ? (
        <span className="font-mono text-console-10 text-text-tertiary">
          {modelCount} model{modelCount === 1 ? '' : 's'}
        </span>
      ) : null}
    </span>
  );
}

/**
 * A vendor's stored credentials by name, the install default marked, and the project
 * defaults read-only (they are set with `archon credential use --project`).
 */
function StoredCredentials({
  cred,
  vendor,
  manage,
  busy,
  onUse,
  onRemove,
}: Pick<
  CredentialRowProps,
  'cred' | 'vendor' | 'manage' | 'busy' | 'onUse' | 'onRemove'
>): ReactElement | null {
  if (vendor.credentials.length === 0 && vendor.projectDefaults.length === 0) return null;
  const installName = vendor.installDefault?.name;
  return (
    <div className="flex flex-col gap-1 pl-3 text-console-12">
      {vendor.credentials.map(c => {
        const isDefault = c.name === installName;
        const pending = busy === `${cred.vendor}/${c.name}`;
        return (
          <div key={c.name} className="flex flex-wrap items-center justify-between gap-2">
            <span className="flex items-baseline gap-2">
              <span className="font-mono text-text-primary">{c.name}</span>
              <span className="font-mono text-console-10 text-text-tertiary">
                {c.kind === 'oauth' ? 'subscription' : 'API key'}
              </span>
              {isDefault ? (
                <span className="rounded-full border border-border px-2 py-px font-mono text-console-10 text-success">
                  install default
                </span>
              ) : null}
            </span>
            {manage ? (
              <span className="flex shrink-0 items-center gap-2">
                {isDefault ? (
                  <button
                    type="button"
                    onClick={() => {
                      onUse(null);
                    }}
                    disabled={busy !== null}
                    className={GHOST_BUTTON}
                  >
                    Clear default
                  </button>
                ) : (
                  <button
                    type="button"
                    onClick={() => {
                      onUse(c.name);
                    }}
                    disabled={busy !== null}
                    className={GHOST_BUTTON}
                  >
                    Use as default
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => {
                    onRemove(c.name);
                  }}
                  disabled={busy !== null}
                  className={GHOST_BUTTON}
                >
                  {pending ? 'Removing…' : 'Remove'}
                </button>
              </span>
            ) : null}
          </div>
        );
      })}
      {vendor.installDefault?.missing === true && manage ? (
        <div className="flex justify-end">
          <button
            type="button"
            onClick={() => {
              onUse(null);
            }}
            disabled={busy !== null}
            className={GHOST_BUTTON}
          >
            Clear default
          </button>
        </div>
      ) : null}
      {vendor.projectDefaults.map(d => (
        <p key={d.projectKey} className="font-mono text-console-11 text-text-tertiary">
          project {d.projectName ?? d.projectKey} spends &apos;{d.name}&apos;
          {d.missing ? ' · removed: its runs refuse' : ''}
        </p>
      ))}
    </div>
  );
}

/**
 * Inline flow that stores a new credential for one vendor under a name: an API key
 * (PUT /api/auth/providers/:vendor/:name), or a subscription login once the name is given.
 * The server validates the name and reports a bad one.
 */
function AddCredentialForm({
  cred,
  mode,
  onDone,
}: {
  cred: AgentCredentialStatus;
  mode: AddFlow['mode'];
  onDone: () => void;
}): ReactElement {
  const [name, setName] = useState('');
  const [apiKey, setApiKey] = useState('');
  const [loginName, setLoginName] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const cancelledRef = useCancelledRef();

  if (loginName !== null) {
    return (
      <SubscriptionLoginFlow
        provider={cred.vendor}
        name={loginName}
        displayName={cred.displayName}
        onDone={onDone}
      />
    );
  }

  const saveKey = async (): Promise<void> => {
    setSaving(true);
    setError(null);
    try {
      await skill.setProviderKey(cred.vendor, name.trim(), apiKey.trim());
      // Invalidation only touches the cache Map (no React state), so it is
      // unmount-safe — run it BEFORE the cancelled guard, or a mid-save
      // unmount leaves a stored key unlisted (I1).
      invalidate(K.providerConnections);
      if (cancelledRef.current) return;
      onDone();
    } catch (e: unknown) {
      if (cancelledRef.current) return;
      setError(e instanceof Error ? e.message : 'Failed to save key.');
      setSaving(false);
    }
  };

  const ready = name.trim() !== '' && (mode === 'login' || apiKey.trim() !== '');
  return (
    <div className="flex flex-col gap-2 rounded border border-border bg-surface-inset p-3">
      <div className="flex flex-col gap-2 sm:flex-row">
        <input
          type="text"
          value={name}
          onChange={e => {
            setName(e.target.value);
          }}
          placeholder="Name, e.g. work"
          aria-label="Credential name"
          autoComplete="off"
          className={`${INPUT_CLASS} sm:max-w-40`}
        />
        {mode === 'key' ? (
          <input
            type="password"
            value={apiKey}
            onChange={e => {
              setApiKey(e.target.value);
            }}
            placeholder={`Paste ${cred.displayName} API key`}
            autoComplete="off"
            className={INPUT_CLASS}
          />
        ) : null}
      </div>
      <div className="flex items-center justify-between gap-3">
        {error !== null ? (
          <p className="font-mono text-console-11 text-error">{error}</p>
        ) : (
          <span />
        )}
        <button
          type="button"
          onClick={() => {
            if (mode === 'login') setLoginName(name.trim());
            else void saveKey();
          }}
          disabled={saving || !ready}
          className={BRAND_BUTTON}
        >
          {mode === 'login' ? 'Start login' : saving ? 'Saving…' : 'Save key'}
        </button>
      </div>
    </div>
  );
}

/**
 * Searchable "Add backend…" picker over Pi's not-yet-connected key backends.
 * The result list renders only while a query is typed — the full catalog
 * (30+ vendors) never renders flat (#1956).
 */
function BackendPicker({
  addable,
  modelCounts,
  onPick,
}: {
  addable: AgentCredentialStatus[];
  modelCounts: Map<string, number>;
  onPick: (vendor: string) => void;
}): ReactElement | null {
  const [query, setQuery] = useState('');
  if (addable.length === 0) return null;
  const searching = query.trim() !== '';
  const matches = filterCredentials(addable, query);

  return (
    <div className="flex flex-col gap-1.5">
      <input
        type="text"
        value={query}
        onChange={e => {
          setQuery(e.target.value);
        }}
        placeholder={`Add backend… (search ${String(addable.length)} available)`}
        aria-label="Search backends to connect"
        className={INPUT_CLASS}
      />
      {searching && matches.length > 0 ? (
        <div className="max-h-52 overflow-y-auto rounded border border-border bg-surface-inset">
          {matches.map(c => {
            const count = modelCounts.get(c.vendor);
            return (
              <button
                key={c.vendor}
                type="button"
                onClick={() => {
                  setQuery('');
                  onPick(c.vendor);
                }}
                className="flex w-full items-baseline justify-between gap-3 px-3 py-2 text-left text-console-12 transition-colors hover:bg-surface-hover"
              >
                <span className="flex min-w-0 items-baseline gap-2">
                  <span className="text-text-primary">{c.displayName}</span>
                  <span className="font-mono text-console-10 text-text-tertiary">{c.vendor}</span>
                </span>
                {count !== undefined ? (
                  <span className="shrink-0 font-mono text-console-10 text-text-tertiary">
                    {count} model{count === 1 ? '' : 's'}
                  </span>
                ) : null}
              </button>
            );
          })}
        </div>
      ) : null}
      {searching && matches.length === 0 ? (
        <p className="px-1 font-mono text-console-11 text-text-tertiary">No backend matches.</p>
      ) : null}
    </div>
  );
}
