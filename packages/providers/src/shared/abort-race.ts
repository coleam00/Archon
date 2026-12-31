/**
 * A promise that rejects with `signal`'s abort reason; `release` stops listening. Create it
 * only once an await will race it, so its rejection is always observed.
 */
export function abortRace(signal: AbortSignal): { aborted: Promise<never>; release: () => void } {
  let onAbort: () => void = () => undefined;
  const aborted = new Promise<never>((_resolve, reject) => {
    onAbort = (): void => {
      const reason: unknown = signal.reason;
      reject(reason instanceof Error ? reason : new Error(String(reason)));
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
  return { aborted, release: () => signal.removeEventListener('abort', onAbort) };
}
