import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  type RefObject,
} from "react";

/**
 * Clamps a persisted pane size to [min, max] — an absent/out-of-range stored
 * value falls back to `defaultValue` rather than propagating garbage (a
 * corrupted value, or one left over from a shrunk clamp range in a future
 * release) into the layout.
 */
const clampStored = (
  stored: number | undefined,
  defaultValue: number,
  min: number,
  max: number,
): number => {
  if (stored === undefined || !Number.isFinite(stored)) return defaultValue;
  return Math.min(max, Math.max(min, stored));
};

export interface UsePaneResizeOptions {
  /**
   * The divider's own orientation: "column" for a vertical divider bar
   * dragged left/right (col-resize cursor) — think a column boundary,
   * resizing a WIDTH; "row" for a horizontal divider bar dragged up/down
   * (row-resize cursor), resizing a HEIGHT.
   */
  axis: "column" | "row";
  /**
   * The persisted value, read from the durable ui-state store by the caller
   * (App.tsx), or undefined when nothing is saved. Passed in rather than read
   * here so this hook stays a pure drag mechanism — and so the two callers name
   * their own schema keys, which is where the persistence convention says they
   * belong (see lib/uiState.ts).
   */
  stored: number | undefined;
  /** Persists a new value — a global display pref, same convention as the theme. */
  persist: (value: number) => void;
  /** Value restored on double-click, and used when nothing (valid) is
   * stored yet. */
  defaultValue: number;
  min: number;
  max: number;
  /** The element the drag measures against — its bounding rect is read
   * live on every pointer move (not cached at drag start), so a "column"
   * handle whose own target also happens to be resizing (e.g. by an
   * ancestor) still tracks correctly mid-drag. */
  targetRef: RefObject<HTMLElement | null>;
  /**
   * Maps the pointer's client position (clientX for a "column" axis,
   * clientY for "row") plus the target's current rect to a raw value in
   * the caller's own unit — e.g. `clientX - rect.left` for a pixel width,
   * or `(clientY - rect.top) / rect.height * 100` for a percentage height
   * fraction. The hook clamps the result to [min, max]; callers don't have
   * to.
   */
  fromPointer: (clientPos: number, rect: DOMRect) => number;
  /**
   * Keyboard arrow step, in the same unit as the value. Defaults to 16 — a
   * reasonable per-press increment for a pixel-sized pane. A
   * percentage-based pane should pass a smaller step so one press moves
   * the divider a visually comparable amount.
   */
  step?: number;
}

export interface UsePaneResizeResult {
  /** The current (clamped) value, in the caller's unit. */
  value: number;
  /** Props to spread onto the divider element. */
  handleProps: {
    role: "separator";
    "aria-orientation": "horizontal" | "vertical";
    "aria-valuenow": number;
    "aria-valuemin": number;
    "aria-valuemax": number;
    tabIndex: 0;
    onPointerDown: (event: ReactPointerEvent<HTMLElement>) => void;
    onDoubleClick: () => void;
    onKeyDown: (event: ReactKeyboardEvent<HTMLElement>) => void;
  };
}

/**
 * Shared drag-to-resize mechanics for the sidebar-width and commit-rail/
 * file-pane-split divider handles (see `App.tsx`) — pointer-capture drag
 * along one axis, clamped to [min, max], double-click reset to
 * `defaultValue`, persisted through the caller's `persist` callback as a global
 * display pref (the durable ui-state store — see lib/uiState.ts; this hook
 * itself touches no storage), and keyboard arrows for accessibility (a
 * `separator` SHOULD be operable without a pointer — WAI-ARIA). Modeled on
 * `DiffPane.tsx`'s
 * `SplitResizeHandle`: the pointer-capture drag, clamping, dblclick reset,
 * and persistence are otherwise identical between a pixel-width divider and a
 * percentage-height divider, so only the "pointer position -> raw value"
 * math (`fromPointer`) and the persisted key are caller-specific — one hook
 * covers both rather than two near-duplicate drag implementations.
 *
 * `aria-valuenow` is reported as a 0–100 PERCENTAGE of the [min, max]
 * range rather than the raw value — this keeps the accessible value
 * meaningful (and unit-agnostic) regardless of whether the caller's value
 * is pixels or a percentage itself.
 */
export const usePaneResize = ({
  axis,
  stored,
  persist,
  defaultValue,
  min,
  max,
  targetRef,
  fromPointer,
  step = 16,
}: UsePaneResizeOptions): UsePaneResizeResult => {
  const [value, setValue] = useState(() => clampStored(stored, defaultValue, min, max));
  const clamp = useCallback((raw: number) => Math.min(max, Math.max(min, raw)), [min, max]);

  // The current drag's document-level listener teardown, if a drag is live
  // — also called on unmount, so unmounting mid-drag (e.g. closing the PR
  // tab, or switching panels) can't leak listeners that would otherwise sit
  // until a pointerup that may never arrive for THIS drag (same lesson as
  // `SplitResizeHandle`'s review).
  const endDrag = useRef<(() => void) | null>(null);
  useEffect(() => () => endDrag.current?.(), []);

  const onPointerDown = (event: ReactPointerEvent<HTMLElement>): void => {
    const target = targetRef.current;
    if (!target) return;
    event.preventDefault();
    // Not implemented in jsdom (the test environment) — real browsers
    // always have it, but the drag still works fine without it either way.
    event.currentTarget.setPointerCapture?.(event.pointerId);
    endDrag.current?.(); // a stray previous drag's listeners, just in case
    let latest = value;
    // Only the pointer that started the drag drives it — on touch devices a
    // second finger's moves (or lifts) must not yank or end the divider.
    const dragPointer = event.pointerId;
    const move = (moveEvent: PointerEvent): void => {
      if (moveEvent.pointerId !== dragPointer) return;
      const rect = target.getBoundingClientRect();
      const pos = axis === "column" ? moveEvent.clientX : moveEvent.clientY;
      latest = clamp(fromPointer(pos, rect));
      setValue(latest);
    };
    const end = (endEvent?: PointerEvent): void => {
      // Called with no event by the unmount/stray-drag cleanup — that always
      // ends the drag; a pointerup/cancel from a DIFFERENT pointer doesn't.
      if (endEvent && endEvent.pointerId !== dragPointer) return;
      document.removeEventListener("pointermove", move);
      document.removeEventListener("pointerup", end);
      document.removeEventListener("pointercancel", end);
      endDrag.current = null;
      persist(latest);
    };
    document.addEventListener("pointermove", move);
    document.addEventListener("pointerup", end);
    // A mid-drag pointercancel (e.g. the OS/browser reclaims the pointer —
    // touch scroll takeover, a system gesture) must end the drag exactly
    // like pointerup, or the listeners (and the drag) would otherwise hang
    // around indefinitely, and the last-seen value would never persist.
    document.addEventListener("pointercancel", end);
    endDrag.current = end;
  };

  const onDoubleClick = (): void => {
    setValue(defaultValue);
    persist(defaultValue);
  };

  const onKeyDown = (event: ReactKeyboardEvent<HTMLElement>): void => {
    const decreaseKey = axis === "column" ? "ArrowLeft" : "ArrowUp";
    const increaseKey = axis === "column" ? "ArrowRight" : "ArrowDown";
    let next: number | null = null;
    if (event.key === decreaseKey) next = clamp(value - step);
    else if (event.key === increaseKey) next = clamp(value + step);
    else if (event.key === "Home") next = min;
    else if (event.key === "End") next = max;
    if (next === null) return;
    event.preventDefault();
    setValue(next);
    persist(next);
  };

  const percent = max === min ? 0 : Math.round(((value - min) / (max - min)) * 100);

  return {
    value,
    handleProps: {
      role: "separator",
      "aria-orientation": axis === "column" ? "vertical" : "horizontal",
      "aria-valuenow": percent,
      "aria-valuemin": 0,
      "aria-valuemax": 100,
      tabIndex: 0,
      onPointerDown,
      onDoubleClick,
      onKeyDown,
    },
  };
};
