import { useEffect, useState } from 'react';

/** How long typing must pause before the server is asked. */
const TYPING_PAUSE_MS = 250;

/** `text` as it stood when typing last paused, so a search asks the server once and not per key. */
export function usePausedText(text: string): string {
  const [paused, setPaused] = useState(text);
  useEffect(() => {
    const timer = setTimeout(() => {
      setPaused(text);
    }, TYPING_PAUSE_MS);
    return (): void => {
      clearTimeout(timer);
    };
  }, [text]);
  return paused;
}
