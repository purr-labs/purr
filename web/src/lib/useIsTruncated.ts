import { useCallback, useRef, useState, type RefCallback } from "react";

/**
 * True once the trigger element's own text is actually clipped by its
 * `text-overflow: ellipsis` (`scrollWidth > clientWidth`) — cheap enough to
 * recompute on every resize via `ResizeObserver`, the same convention
 * `DiffPane.tsx`'s split-column measurement uses (a callback ref that owns
 * its own observer, rather than a `useRef` + `useLayoutEffect` pair).
 *
 * Gates the title/path tooltips (`Header.tsx`, `ContentHead.tsx`): the
 * shared `<Tooltip>` primitive (`components/Tooltip.tsx`) has no overflow
 * detection of its own — deliberately; most of ITS callers show content
 * that's DIFFERENT from what's visible, not a repeat of it — so this is
 * layered on top only where the tooltip's whole job is to reveal text the
 * ellipsis just hid. Without it, a short title/path that never actually
 * ellipsizes still pops a tooltip that just repeats what's already on
 * screen. Callers attach the returned ref to the SAME element that carries
 * the ellipsis CSS, and only render `<Tooltip>` around it when this is true.
 */
export const useIsTruncated = (): [RefCallback<HTMLElement>, boolean] => {
  const [truncated, setTruncated] = useState(false);
  const observerRef = useRef<ResizeObserver | null>(null);

  const ref = useCallback<RefCallback<HTMLElement>>((node) => {
    observerRef.current?.disconnect();
    observerRef.current = null;
    if (!node) {
      setTruncated(false);
      return;
    }
    const check = (): void => setTruncated(node.scrollWidth > node.clientWidth);
    check();
    const observer = new ResizeObserver(check);
    observer.observe(node);
    observerRef.current = observer;
  }, []);

  return [ref, truncated];
};
