import { useCallback, useRef, type MouseEvent } from "react";

/**
 * For lists where both the arrow keys and the pointer move the selection:
 * whether a row's `mousemove` is the pointer really moving. Rows also appear
 * and scroll under a resting pointer (on open, on arrow keys, as results
 * stream in), and browsers report that as `mouseenter`, some as `mousemove`
 * too, at unchanged coordinates. So the first position seen is only a baseline.
 */
export const usePointerMoved = (): ((event: MouseEvent) => boolean) => {
  const last = useRef<{ x: number; y: number } | null>(null);
  return useCallback((event) => {
    const { clientX: x, clientY: y } = event;
    const previous = last.current;
    last.current = { x, y };
    return previous !== null && (previous.x !== x || previous.y !== y);
  }, []);
};
