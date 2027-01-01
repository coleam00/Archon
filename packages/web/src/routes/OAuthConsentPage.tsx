import { useEffect, useState } from 'react';
import { useLocation } from 'react-router';
import { authClient } from '@/lib/auth-client';
import { oauthContinuation } from '@/lib/auth-navigation';

/** What reading covers that a person may not expect of it. */
const READS_FILES_AND_LOGS =
  'That includes the files and the full log of every run, whoever started it. A log can hold a secret that an agent repeated.';

/**
 * What each scope an MCP client can ask for lets it do, in the words the person reads.
 * `operator:write` covers reading too (`mcpScopesCover` on the server), so its line says both.
 */
const SCOPE_DESCRIPTIONS: Readonly<Record<string, string>> = {
  'operator:read': `See runs, attention and state on this install as you. ${READS_FILES_AND_LOGS}`,
  'operator:write': `See runs, attention and state on this install. ${READS_FILES_AND_LOGS} And act on the install as you: answer, approve, start and cancel.`,
  offline_access: 'Stay signed in until you revoke it.',
};

/**
 * Where a signed-in person approves or denies an MCP client acting as them. The server's
 * OAuth authorization endpoint sends them here with a signed query naming the client and the
 * scopes it asks for; the auth client attaches that query to the answer, and the server
 * answers with the client's redirect, which the page follows. Behind SessionGate, so the
 * person is signed in.
 */
export function OAuthConsentPage(): React.ReactElement {
  const { search } = useLocation();
  const query = new URLSearchParams(search);
  const clientId = query.get('client_id') ?? '';
  const scopes = (query.get('scope') ?? '').split(' ').filter(Boolean);
  const [clientName, setClientName] = useState<string | undefined>();
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  useEffect(() => {
    let current = true;
    void authClient
      .$fetch<{ client_name?: string }>('/oauth2/public-client', {
        method: 'GET',
        query: { client_id: clientId },
      })
      .then(({ data }) => {
        if (current && data?.client_name) setClientName(data.client_name);
      });
    return () => {
      current = false;
    };
  }, [clientId]);

  async function answer(accept: boolean): Promise<void> {
    setError(null);
    setSubmitting(true);
    try {
      const { data, error: refused } = await authClient.$fetch('/oauth2/consent', {
        method: 'POST',
        body: { accept },
      });
      const next = oauthContinuation(data);
      if (refused || !next) {
        setError(refused?.message ?? 'The server did not continue the sign-in. Please try again.');
        return;
      }
      window.location.assign(next);
    } catch {
      setError('Could not reach the server. Please try again.');
    } finally {
      setSubmitting(false);
    }
  }

  const { heading, detail } = consentLabel(clientId, clientName, query.get('redirect_uri'));

  return (
    <div className="flex h-screen items-center justify-center bg-background p-8">
      <div className="w-full max-w-sm rounded-xl border border-border bg-surface p-8 shadow-lg">
        <h1 className="mb-1 text-lg font-semibold text-text-primary">{heading}</h1>
        <p className="mb-4 text-sm text-text-secondary">
          {detail && `${detail} `}It asks to use this Archon install as you, and will be able to:
        </p>
        <ul className="mb-6 flex list-disc flex-col gap-1 pl-5 text-sm text-text-primary">
          {scopes.map(scope => (
            <li key={scope}>{SCOPE_DESCRIPTIONS[scope] ?? scope}</li>
          ))}
        </ul>

        {error && (
          <div className="mb-4 rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm text-destructive">
            {error}
          </div>
        )}

        <div className="flex gap-3">
          <button
            type="button"
            disabled={submitting}
            onClick={() => void answer(false)}
            className="h-10 flex-1 rounded-md border border-border px-4 text-sm font-semibold text-text-primary hover:bg-background focus-visible:ring-2 focus-visible:ring-primary disabled:opacity-50"
          >
            Deny
          </button>
          <button
            type="button"
            disabled={submitting}
            onClick={() => void answer(true)}
            className="h-10 flex-1 rounded-md bg-primary px-4 text-sm font-semibold text-primary-foreground hover:opacity-90 focus-visible:ring-2 focus-visible:ring-primary disabled:opacity-50"
          >
            Allow
          </button>
        </div>
      </div>
    </div>
  );
}

/**
 * How the page names the client, decided here for every kind of client so a self-chosen name
 * can never take the verified form.
 *
 * - An https client id is a metadata document (CIMD): the server fetched it from that URL and
 *   checked that it names this id, so its host vouches for the name: "Allow ChatGPT (chatgpt.com)?".
 * - Any other client (registered by DCR) chose its own name, which nobody checked. It is shown as
 *   that client's claim, beside the host the browser goes back to (the signed `redirect_uri`).
 */
function consentLabel(
  clientId: string,
  clientName: string | undefined,
  redirectUri: string | null
): { heading: string; detail: string } {
  const documentHost = httpsHost(clientId);
  if (documentHost) {
    const client = clientName ? `${clientName} (${documentHost})` : documentHost;
    return { heading: `Allow ${client}?`, detail: '' };
  }
  const returnHost = redirectUri && URL.canParse(redirectUri) ? new URL(redirectUri).host : null;
  const claim = clientName ? `It calls itself "${clientName}", which Archon cannot verify.` : '';
  return {
    heading: 'Allow an unverified client?',
    detail: [claim, returnHost ? `If you allow it, you go back to ${returnHost}.` : '']
      .filter(Boolean)
      .join(' '),
  };
}

/** The host of `value` when it is an https URL, else null. */
function httpsHost(value: string): string | null {
  if (!URL.canParse(value)) return null;
  const url = new URL(value);
  return url.protocol === 'https:' ? url.host : null;
}
