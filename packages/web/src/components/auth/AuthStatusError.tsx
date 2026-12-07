/** Shown in place of any route that cannot decide what to render until auth status is known. */
export function AuthStatusError({ onRetry }: { onRetry: () => void }): React.ReactElement {
  return (
    <div
      role="alert"
      className="flex h-screen flex-col items-center justify-center gap-4 p-6 text-center"
    >
      <p>Could not check authentication. Try again when the server is reachable.</p>
      <button type="button" onClick={onRetry} className="rounded border border-border px-4 py-2">
        Try again
      </button>
    </div>
  );
}
