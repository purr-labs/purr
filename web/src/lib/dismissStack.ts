import { useEffect, useRef } from "react";

import { useDockCovered } from "./dockCovered.ts";

/**
 * Shared LIFO Escape dismissal stack for floating overlays (modals, sheets,
 * popovers, menus, tooltips, hovercards, `@mention` autocomplete, `NoteChip`,
 * `ImageLightbox`, `MoveComparison`).
 *
 * One `document` capture-phase listener closes only the topmost (last-registered)
 * entry per `Escape` keystroke, peeling off one floating layer at a time (e.g.
 * `@mention` over `ReviewBar`, a row `Menu` over `PrSelector`, or a `Tooltip`
 * over `SettingsModal`) while still letting `window` capture-phase gesture
 * cancellers (`useListDrag`) abort an active pointer drag first.
 */

type CloseFn = () => void;

const stack: CloseFn[] = [];
let attached = false;

const onCaptureKeyDown = (event: KeyboardEvent): void => {
  if (event.key !== "Escape" || event.isComposing) return;
  const top = stack.at(-1);
  if (!top) return;
  event.preventDefault();
  event.stopPropagation();
  event.stopImmediatePropagation?.();
  top();
};

const ensureListener = (): void => {
  if (attached) return;
  document.addEventListener("keydown", onCaptureKeyDown, true);
  attached = true;
};

/**
 * Imperative registration for hooks/tests that manage their own callback ref.
 * Prefer `useDismissible` in React components so re-renders never splice and
 * re-push an entry above newer child overlays.
 */
export const pushDismissible = (close: CloseFn): (() => void) => {
  ensureListener();
  stack.push(close);
  return () => {
    const index = stack.lastIndexOf(close);
    if (index !== -1) stack.splice(index, 1);
  };
};

/**
 * Registers `close` on the Escape stack for exactly as long as `open` is true,
 * holding `close` behind a ref so parent re-renders never disturb LIFO order. Inside a covered
 * dock occupant (`DockCoveredContext`) it is off the stack: Escape belongs to what covers it.
 */
export const useDismissible = (open: boolean, close: CloseFn): void => {
  const covered = useDockCovered();
  const closeRef = useRef(close);
  closeRef.current = close;

  useEffect(() => {
    if (!open || covered) return undefined;
    return pushDismissible(() => closeRef.current());
  }, [open, covered]);
};

/** Test-only: clears the stack between test cases. */
export const resetDismissStackForTests = (): void => {
  stack.length = 0;
};
