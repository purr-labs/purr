/**
 * A shared "topmost dismissible wins" stack for Escape: every open popover
 * that must be dismissible-by-Escape per WCAG 1.4.13 — a tooltip
 * (`useTooltip.ts`), a user hovercard (`Hovercard.tsx`), a delete-confirm
 * (`DiffPane.tsx`'s `DeleteButton`) — registers itself here while open via
 * `pushDismissible`, and ONE document-level capture listener (attached
 * lazily on first use, then simply left attached — a no-op call with an
 * empty stack costs nothing) closes only the LAST-registered (topmost)
 * entry on Escape.
 *
 * Why not just have each popover register its own independent
 * `document.addEventListener("keydown", ..., true)` and call
 * `stopPropagation()`? `stopPropagation` only stops an event from reaching
 * OTHER NODES (or bubbling to the next phase) — it does nothing to stop
 * sibling listeners already registered on the SAME node in the SAME phase,
 * and every one of these popovers' Escape listeners was on the very same
 * node or (`document`, capture). With N popovers open at once (e.g. a
 * tooltip hovering over an open user hovercard), all N independent capture
 * listeners fire on a single Escape, each closing its own popover — one
 * keypress closes everything simultaneously instead of peeling off one
 * layer at a time. Routing every popover through this single shared
 * listener sidesteps the multi-listener problem entirely: there is only
 * ever ONE document capture listener for Escape dismissal, so there is
 * nothing else on that node/phase for it to race.
 */

/** Registered while its popover is open; removed on close/unmount. */
type CloseFn = () => void;

const stack: CloseFn[] = [];
let attached = false;

const onKeyDown = (event: KeyboardEvent): void => {
  if (event.key !== "Escape") return;
  // An IME composition's Escape cancels the composition, not the popover.
  if (event.isComposing) return;
  const top = stack.at(-1);
  if (!top) return;
  // Capture phase, and consumed here rather than left to bubble: the
  // bubble-phase global keymap (closing the review drawer/panels) must
  // never also react to the SAME Escape that just dismissed a popover.
  event.preventDefault();
  event.stopPropagation();
  event.stopImmediatePropagation?.();
  top();
};

const ensureListener = (): void => {
  if (attached) return;
  document.addEventListener("keydown", onKeyDown, true);
  attached = true;
};

/**
 * Registers `close` as the current topmost dismissible popover. Call once
 * per "opened" transition (e.g. in a `useEffect`/`useLayoutEffect` gated on
 * `open`); call the returned function on close/unmount to unregister —
 * typically that effect's own cleanup.
 */
export const pushDismissible = (close: CloseFn): (() => void) => {
  ensureListener();
  stack.push(close);
  return () => {
    // `lastIndexOf` rather than a plain `indexOf`+splice-by-identity
    // mismatch risk: two popovers could in principle register the exact
    // same function reference (unlikely, but cheap to get right) — removing
    // the LAST occurrence matches "this specific registration" regardless.
    const index = stack.lastIndexOf(close);
    if (index !== -1) stack.splice(index, 1);
  };
};

/** Test-only: resets the stack between test files/cases without having to
 * re-import a fresh module (the listener, once attached, stays attached —
 * that's by design — but a stale stack from a prior test's unmounted
 * component would otherwise leak into the next). */
export const resetDismissStackForTests = (): void => {
  stack.length = 0;
};
