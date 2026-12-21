import { useState } from 'react';
import { Navigate, useLocation, useNavigate } from 'react-router';
import { AuthStatusError } from '@/components/auth/AuthStatusError';
import {
  hasSignedOAuthQuery,
  loginReturnDestination,
  oauthContinuation,
} from '@/lib/auth-navigation';
import { useAuthStatus } from '@/lib/auth-status';
import { signIn, signUp, useSession } from '@/lib/auth-client';

type Mode = 'login' | 'signup';

const inputClassName =
  'h-10 w-full rounded-md border border-border bg-background px-3 text-base text-text-primary outline-none focus-visible:ring-2 focus-visible:ring-primary';

/**
 * Email/password login + signup for opt-in web auth. Signup may be gated by an
 * invite allowlist (the server returns a 403 the form surfaces). Rendered only
 * when auth is enabled; SessionGate routes here when there is no session.
 *
 * The server's OAuth authorization endpoint also sends a person here, with a signed query,
 * when an MCP client asks them to sign in. Then signing in continues that authorization: the
 * server answers with the next URL (the consent page, or the client) and the page follows it.
 * A person already signed in still signs in again, since the client asked for a login.
 */
export function LoginPage(): React.ReactElement {
  const navigate = useNavigate();
  const location = useLocation();
  const returnTo = loginReturnDestination(location.state);
  const authorizing = hasSignedOAuthQuery(location.search);
  const { data: session } = useSession();
  const { data: status, error: statusError, refetch } = useAuthStatus();

  const [mode, setMode] = useState<Mode>('login');
  const [name, setName] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  // Without a status, auth may be off and the form would ask for credentials nobody has.
  if (statusError) {
    return <AuthStatusError error={statusError} onRetry={refetch} />;
  }

  // Already signed in (or auth disabled) → bounce to the app. Declarative
  // redirect (not an imperative navigate() in render) so we short-circuit before
  // rendering the form and don't fire a side effect during React's render phase.
  if ((session?.user && !authorizing) || status?.enabled === false) {
    return <Navigate to={returnTo} replace />;
  }

  async function handleSubmit(e: React.FormEvent): Promise<void> {
    e.preventDefault();
    setError(null);
    setSubmitting(true);
    try {
      const result =
        mode === 'login'
          ? await signIn.email({ email, password })
          : await signUp.email({ email, password, name: name.trim() || email.split('@')[0] });
      if (result.error) {
        setError(result.error.message ?? 'Authentication failed. Please try again.');
        return;
      }
      const next = oauthContinuation(result.data);
      if (next) {
        window.location.assign(next);
        return;
      }
      navigate(returnTo, { replace: true });
    } catch {
      setError('Could not reach the server. Please try again.');
    } finally {
      setSubmitting(false);
    }
  }

  // Self-serve signup is off when the server reports `disabled` (no allowlist +
  // no open-signup flag). Hide the signup affordance entirely so we don't invite
  // a registration the server will only 403. Defaults to allowed while status is
  // still loading (it resolves quickly and the gate only renders when auth is on).
  const signupAllowed = status?.signup !== 'disabled';
  const isSignup = mode === 'signup';

  return (
    <div className="flex h-screen items-center justify-center bg-background p-8">
      <div className="w-full max-w-sm rounded-xl border border-border bg-surface p-8 shadow-lg">
        <div className="mb-6 flex items-center gap-2">
          <div className="flex h-8 w-8 items-center justify-center rounded-md bg-primary">
            <span className="text-sm font-semibold text-primary-foreground">A</span>
          </div>
          <span className="text-base font-semibold text-text-primary">Archon</span>
        </div>

        <h1 className="mb-1 text-lg font-semibold text-text-primary">
          {isSignup ? 'Create your account' : 'Sign in'}
        </h1>
        <p className="mb-6 text-sm text-text-secondary">
          {isSignup
            ? status?.signup === 'allowlist'
              ? 'Signup is invite-only — use an allowlisted email.'
              : 'Create an account to continue.'
            : 'Sign in to your Archon workspace.'}
        </p>

        {error && (
          <div className="mb-4 rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm text-destructive">
            {error}
          </div>
        )}

        <form onSubmit={handleSubmit} className="flex flex-col gap-3">
          {isSignup && (
            <label className="flex flex-col gap-1">
              <span className="text-xs font-medium text-text-secondary">Name</span>
              <input
                className={inputClassName}
                type="text"
                autoComplete="name"
                value={name}
                onChange={e => {
                  setName(e.target.value);
                }}
                placeholder="Ada Lovelace"
              />
            </label>
          )}
          <label className="flex flex-col gap-1">
            <span className="text-xs font-medium text-text-secondary">Email</span>
            <input
              className={inputClassName}
              type="email"
              autoComplete="email"
              required
              value={email}
              onChange={e => {
                setEmail(e.target.value);
              }}
              placeholder="you@example.com"
            />
          </label>
          <label className="flex flex-col gap-1">
            <span className="text-xs font-medium text-text-secondary">Password</span>
            <input
              className={inputClassName}
              type="password"
              autoComplete={isSignup ? 'new-password' : 'current-password'}
              required
              minLength={8}
              value={password}
              onChange={e => {
                setPassword(e.target.value);
              }}
              placeholder="••••••••"
            />
          </label>

          <button
            type="submit"
            disabled={submitting}
            className="mt-2 h-10 w-full rounded-md bg-primary px-4 text-sm font-semibold text-primary-foreground hover:opacity-90 focus-visible:ring-2 focus-visible:ring-primary disabled:opacity-50"
          >
            {submitting ? 'Please wait…' : isSignup ? 'Create account' : 'Sign in'}
          </button>
        </form>

        {signupAllowed && (
          <button
            type="button"
            onClick={() => {
              setMode(isSignup ? 'login' : 'signup');
              setError(null);
            }}
            className="mt-4 w-full text-center text-sm text-text-secondary hover:text-text-primary"
          >
            {isSignup ? 'Already have an account? Sign in' : "Don't have an account? Sign up"}
          </button>
        )}
      </div>
    </div>
  );
}
