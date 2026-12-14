import { useState } from 'react';

interface AuthStatusErrorProps {
  error: Error;
  onRetry: () => void;
}

/** Shown in place of any route that cannot decide what to render until auth status is known. */
export function AuthStatusError({ error, onRetry }: AuthStatusErrorProps): React.ReactElement {
  // Each failed read is a new Error, so the button stays disabled until the retry settles. The
  // store would queue a second click as another read, whose failure could replace a success.
  const [retriedError, setRetriedError] = useState<Error | null>(null);

  return (
    <div
      role="alert"
      className="flex h-screen flex-col items-center justify-center gap-4 p-6 text-center"
    >
      <p>Could not check authentication. Try again when the server is reachable.</p>
      <button
        type="button"
        disabled={retriedError === error}
        onClick={() => {
          setRetriedError(error);
          onRetry();
        }}
        className="rounded border border-border px-4 py-2 disabled:opacity-50"
      >
        Try again
      </button>
    </div>
  );
}
