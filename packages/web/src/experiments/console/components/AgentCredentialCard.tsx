import { useState, type ReactElement } from 'react';
import * as skill from '../skills';
import type {
  AgentCredentialStatus,
  AgentCredentials,
  CredentialStatus,
  ProviderKeyConnection,
} from '../skills';
import { invalidate } from '../store/cache';
import { K } from '../store/keys';
import {
  agentReadiness,
  connectionLabel,
  filterCredentials,
  nativeCheckVerdict,
  splitPiCredentials,
  unconsumedConnectionNote,
  type AgentReadinessState,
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

/**
 * One agent card for the Settings → Agents panel (#1956). Renders the agent's
 * credential surface from the grouped GET /api/auth/providers matrix:
 * - static single-credential agents (Claude/Codex): all rows inline;
 * - Pi: connected/install-env rows + a searchable "Add backend…" picker over
 *   the rest, ambient chains as status-only rows at the bottom;
 * - dynamic agents: no rows; the agent resolves its credentials at runtime.
 *
 * `connectEnabled` is false when the caller has no signed-in identity (`enabled: false`
 * from GET /api/auth/providers) — cards stay visible as status display, but every
 * connect/disconnect/login affordance hides.
 */
export function AgentCredentialCard({
  agent,
  connections,
  connectEnabled,
  piModelCounts,
}: {
  agent: AgentCredentials;
  connections: ProviderKeyConnection[];
  connectEnabled: boolean;
  piModelCounts: Map<string, number>;
}): ReactElement {
  const [message, setMessage] = useState<string | null>(null);
  // At most one inline flow open per card: an API-key form or a login flow.
  const [keyVendor, setKeyVendor] = useState<string | null>(null);
  const [loginVendor, setLoginVendor] = useState<string | null>(null);
  const [disconnecting, setDisconnecting] = useState<string | null>(null);
  // The agent's own login check, run on request; the listing never runs it.
  const [checking, setChecking] = useState(false);
  const [verdict, setVerdict] = useState<CredentialStatus | null>(null);

  // Guards only the card's own async actions (disconnect, check). KeyConnectForm
  // carries its own ref — its lifetime is shorter than the card's (it
  // unmounts when the inline flow closes).
  const cancelledRef = useCancelledRef();

  const disconnect = async (vendor: string): Promise<void> => {
    setDisconnecting(vendor);
    setMessage(null);
    try {
      await skill.deleteProviderKey(vendor);
      // Invalidation only touches the cache Map (no React state), so it is
      // unmount-safe — never gate it behind the cancelled guard, or a
      // mid-flight unmount leaves stale connection state in the cache (I1).
      invalidate(K.providerConnections);
    } catch (e: unknown) {
      if (cancelledRef.current) return;
      setMessage(e instanceof Error ? e.message : 'Disconnect failed.');
    } finally {
      if (!cancelledRef.current) setDisconnecting(null);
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
  const groups = isMultiBackend ? splitPiCredentials(agent) : null;
  const inlineRows = groups ? groups.active : agent.credentials;
  // The picker-selected backend (not yet connected) whose key form is open.
  const pickedAddable =
    groups && keyVendor !== null ? groups.addable.find(c => c.vendor === keyVendor) : undefined;

  const row = (cred: AgentCredentialStatus): ReactElement => (
    <CredentialRow
      key={cred.vendor}
      cred={cred}
      label={connectionLabel(connections, cred.vendor)}
      connectEnabled={connectEnabled}
      keyFormOpen={keyVendor === cred.vendor}
      loginOpen={loginVendor === cred.vendor}
      busy={disconnecting === cred.vendor}
      // Model counts come from the Pi catalog — only meaningful on the
      // multi-backend (Pi) card, not for e.g. the Claude card's 'anthropic' row.
      modelCount={isMultiBackend ? piModelCounts.get(cred.vendor) : undefined}
      onOpenKeyForm={() => {
        setKeyVendor(cred.vendor);
        setLoginVendor(null);
      }}
      onCloseKeyForm={() => {
        setKeyVendor(null);
      }}
      onOpenLogin={() => {
        setLoginVendor(cred.vendor);
        setKeyVendor(null);
      }}
      onCloseLogin={() => {
        setLoginVendor(null);
      }}
      onDisconnect={() => void disconnect(cred.vendor)}
    />
  );

  const renderStaticCredentials = (): ReactElement => (
    <>
      {inlineRows.length > 0 ? (
        <div className="flex flex-col gap-2">{inlineRows.map(row)}</div>
      ) : isMultiBackend ? (
        <p className="text-console-12 text-text-tertiary">No backends connected yet.</p>
      ) : null}

      {groups && connectEnabled ? (
        <BackendPicker
          addable={groups.addable}
          modelCounts={piModelCounts}
          onPick={vendor => {
            setKeyVendor(vendor);
            setLoginVendor(null);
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
 * One credential row: display name + muted vendor id, connection/env status,
 * and (when `connectEnabled`) the connect-key / subscription-login /
 * disconnect affordances. The inline key form and login flow render below the
 * row so the row itself stays scannable.
 */
interface CredentialRowProps {
  cred: AgentCredentialStatus;
  label: string | null;
  connectEnabled: boolean;
  keyFormOpen: boolean;
  loginOpen: boolean;
  busy: boolean;
  modelCount: number | undefined;
  onOpenKeyForm: () => void;
  onCloseKeyForm: () => void;
  onOpenLogin: () => void;
  onCloseLogin: () => void;
  onDisconnect: () => void;
}

function CredentialRow(props: CredentialRowProps): ReactElement {
  const { cred, label, modelCount, keyFormOpen, loginOpen, onCloseKeyForm, onCloseLogin } = props;
  return (
    <div className="flex flex-col gap-2">
      <div className="flex flex-wrap items-center justify-between gap-3 rounded border border-border bg-surface-inset px-3 py-2 text-console-12">
        <CredentialIdentity cred={cred} label={label} modelCount={modelCount} />
        <CredentialActions {...props} />
      </div>
      {keyFormOpen ? <KeyConnectForm cred={cred} onDone={onCloseKeyForm} /> : null}
      {loginOpen ? (
        <SubscriptionLoginFlow
          provider={cred.vendor}
          displayName={cred.displayName}
          onDone={onCloseLogin}
        />
      ) : null}
    </div>
  );
}

function CredentialIdentity({
  cred,
  label,
  modelCount,
}: Pick<CredentialRowProps, 'cred' | 'label' | 'modelCount'>): ReactElement {
  const unconsumedNote = unconsumedConnectionNote(cred);
  return (
    <span className="flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-0.5">
      <span className="font-medium text-text-primary">{cred.displayName}</span>
      <span className="font-mono text-console-10 text-text-tertiary">{cred.vendor}</span>
      {unconsumedNote !== null ? (
        <span className="font-mono text-console-11 text-text-tertiary">{unconsumedNote}</span>
      ) : cred.connected === 'api_key' ? (
        <span className="font-mono text-console-11 text-success">
          API key connected{label ? ` · ${label}` : ''}
        </span>
      ) : cred.connected === 'oauth' ? (
        <span className="font-mono text-console-11 text-success">subscription connected</span>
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

function CredentialActions({
  cred,
  connectEnabled,
  keyFormOpen,
  loginOpen,
  busy,
  onOpenKeyForm,
  onCloseKeyForm,
  onOpenLogin,
  onDisconnect,
}: Pick<
  CredentialRowProps,
  | 'cred'
  | 'connectEnabled'
  | 'keyFormOpen'
  | 'loginOpen'
  | 'busy'
  | 'onOpenKeyForm'
  | 'onCloseKeyForm'
  | 'onOpenLogin'
  | 'onDisconnect'
>): ReactElement {
  // Deliberate gating asymmetry: key connect derives from the declared
  // `kinds`, but login uses `subscriptionAvailable` — the server-evaluated
  // runtime gate (it can disable a declared 'subscription' kind, as it did
  // for Codex until #1924). Don't "fix" login to follow the `kinds` pattern.
  const canConnectKey = connectEnabled && cred.kinds.includes('api_key') && cred.connected === null;
  const canLogin = connectEnabled && cred.subscriptionAvailable && cred.connected !== 'oauth';
  // An unconsumed connection (a Claude subscription on Pi's Anthropic row) belongs to the
  // agent that uses it; disconnecting it here would remove that agent's credential.
  const canDisconnect = connectEnabled && cred.connectionConsumed;

  return (
    <span className="flex shrink-0 items-center gap-2">
      {canLogin ? (
        <button type="button" onClick={onOpenLogin} disabled={loginOpen} className={BRAND_BUTTON}>
          Login
        </button>
      ) : null}
      {canConnectKey ? (
        <button
          type="button"
          onClick={keyFormOpen ? onCloseKeyForm : onOpenKeyForm}
          className={GHOST_BUTTON}
        >
          {keyFormOpen ? 'Cancel' : 'Connect key'}
        </button>
      ) : null}
      {canDisconnect ? (
        <button type="button" onClick={onDisconnect} disabled={busy} className={GHOST_BUTTON}>
          {busy ? 'Disconnecting…' : 'Disconnect'}
        </button>
      ) : null}
    </span>
  );
}

/** Inline API-key connect form for one vendor (PUT /api/auth/providers/:vendor). */
function KeyConnectForm({
  cred,
  onDone,
}: {
  cred: AgentCredentialStatus;
  onDone: () => void;
}): ReactElement {
  const [apiKey, setApiKey] = useState('');
  const [label, setLabel] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const cancelledRef = useCancelledRef();

  const save = async (): Promise<void> => {
    if (apiKey.trim() === '') return;
    setSaving(true);
    setError(null);
    try {
      await skill.setProviderKey(cred.vendor, apiKey.trim(), label.trim() || undefined);
      // Invalidation only touches the cache Map (no React state), so it is
      // unmount-safe — run it BEFORE the cancelled guard, or a mid-save
      // unmount leaves a stored key rendered as "not connected" (I1).
      invalidate(K.providerConnections);
      if (cancelledRef.current) return;
      onDone();
    } catch (e: unknown) {
      if (cancelledRef.current) return;
      setError(e instanceof Error ? e.message : 'Failed to save key.');
      setSaving(false);
    }
  };

  return (
    <div className="flex flex-col gap-2 rounded border border-border bg-surface-inset p-3">
      <div className="flex flex-col gap-2 sm:flex-row">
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
        <input
          type="text"
          value={label}
          onChange={e => {
            setLabel(e.target.value);
          }}
          placeholder="Label (optional)"
          className={`${INPUT_CLASS} sm:max-w-40`}
        />
      </div>
      <div className="flex items-center justify-between gap-3">
        {error !== null ? (
          <p className="font-mono text-console-11 text-error">{error}</p>
        ) : (
          <span />
        )}
        <button
          type="button"
          onClick={() => void save()}
          disabled={saving || apiKey.trim() === ''}
          className={BRAND_BUTTON}
        >
          {saving ? 'Saving…' : 'Connect'}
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
