import { useEffect, useState } from "react";

/**
 * `value`, trailing-debounced by `delayMs` — for typing-driven server calls. A `delayMs` that
 * drops to 0 ends the wait.
 */
export const useDebouncedValue = <T>(value: T, delayMs: number): T => {
  const [debounced, setDebounced] = useState(value);
  useEffect(() => {
    const timer = setTimeout(() => setDebounced(value), delayMs);
    return () => clearTimeout(timer);
  }, [value, delayMs]);
  return debounced;
};
