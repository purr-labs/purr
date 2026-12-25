import {
  useCallback,
  useEffect,
  useMemo,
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
  /**
   * The element the drag measures against. Its bounding rect is measured ONCE
   * on `pointerdown` and reused for the whole drag, deliberately: reading it
   * per move meant reading layout that the previous move had just dirtied, i.e.
   * a forced synchronous reflow on every pointer event, against a document that
   * can be a full-context folder diff.
   *
   * Caching is sound because every caller's `fromPointer` reads only the edge
   * its own drag cannot move: the sidebar measures from `rect.left` and the
   * inspector from `rect.right` (each is the outermost column, so that edge is
   * pinned), and the sidebar's commits/files split measures `rect.top`/
   * `rect.height` of the aside, which a VERTICAL drag does not change. A future
   * caller whose own drag moves the edge it measures from would need a live
   * read — and should say so here.
   */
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
  /**
   * Which way the value grows as the separator moves along the axis.
   *
   * "forward" (the default) is a handle on the far edge of what it resizes —
   * the sidebar's right edge, the commit rail's bottom edge: moving the
   * separator right/down makes the pane BIGGER. "reverse" is a handle on the
   * near edge, like the Conversation column's LEFT edge, where moving the
   * separator right makes that pane SMALLER.
   *
   * Only the keyboard needs telling: `fromPointer` already encodes the
   * geometry for the pointer, but WAI-ARIA's window-splitter keys are about
   * where the SEPARATOR goes, so ArrowRight has to move it right either way —
   * growing a forward pane and shrinking a reverse one. Home/End keep meaning
   * the pane's own minimum/maximum size, as they do for a forward handle.
   */
  direction?: "forward" | "reverse";
  /**
   * Called once before a resize changes anything: on pointer-down, on a key
   * that resizes, and on the double-click reset.
   */
  onStart?: () => void;
  /**
   * Applies a MID-DRAG value straight to the DOM, bypassing React entirely.
   *
   * A drag used to call `setValue` on every `pointermove`, which re-rendered
   * the whole `App` subtree (a fresh style object, the un-memoized `Sidebar`
   * and its file list, the inspector, the dock) up to 120 times a second. The
   * value itself only ever becomes a CSS variable or a width, so the caller can
   * write that one property itself and let React find out once, on pointerup.
   *
   * Called at most once per animation frame while dragging. The hook still
   * commits the final value to state on pointerup, so React's own render writes
   * the same value and the imperative one is simply superseded. Callers without
   * a live path can omit this and keep the state-per-move behaviour.
   */
  onLive?: (value: number) => void;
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
  direction = "forward",
  onStart,
  onLive,
}: UsePaneResizeOptions): UsePaneResizeResult => {
  const [value, setValue] = useState(() => clampStored(stored, defaultValue, min, max));
  const clamp = useCallback((raw: number) => Math.min(max, Math.max(min, raw)), [min, max]);

  /**
   * The size the user last ASKED for, which is not always the one on screen:
   * `max` is a live budget (the caller shrinks it when the window narrows, or
   * when the other side column takes space — see App.tsx), so a pane can be
   * squeezed below what was requested and must spring back when the room
   * returns rather than staying small forever. Persistence follows the
   * request, so a relaunch on a wide screen restores the wide pane.
   */
  const desired = useRef(value);
  const request = useCallback(
    (raw: number): number => {
      desired.current = raw;
      const next = clamp(raw);
      setValue(next);
      return next;
    },
    [clamp],
  );

  // `onStart`, `onLive`, `persist` and `fromPointer` are read through refs so callers can
  // keep passing inline closures (App.tsx does) without that making the drag's
  // own listeners stale — they are installed once per drag, not per render —
  // and without it forcing a new `handleProps` object on every render.
  const startRef = useRef(onStart);
  startRef.current = onStart;
  const liveRef = useRef(onLive);
  liveRef.current = onLive;
  const persistRef = useRef(persist);
  persistRef.current = persist;
  const fromPointerRef = useRef(fromPointer);
  fromPointerRef.current = fromPointer;
  // The drag reads the CURRENT value only to seed `latest`, so it goes through
  // a ref too rather than into `onPointerDown`'s dependency list.
  const valueRef = useRef(value);
  valueRef.current = value;
  // `max` is a live budget (see `desired`), so a window that narrows MID-DRAG
  // must clamp against the new one. The drag's listeners are installed once, so
  // reading `clamp` through a ref is what keeps that true — closing over it
  // pinned the drag to whatever budget applied when the pointer went down.
  const clampRef = useRef(clamp);
  clampRef.current = clamp;

  // Re-fit whenever the budget moves: `max` shrinking squeezes the pane down,
  // `max` growing again restores what was asked for. Idempotent, so a render
  // that leaves the budget alone changes nothing.
  useEffect(() => setValue(clamp(desired.current)), [clamp]);

  // The current drag's document-level listener teardown, if a drag is live
  // — also called on unmount, so unmounting mid-drag (e.g. closing the PR
  // tab, or switching panels) can't leak listeners that would otherwise sit
  // until a pointerup that may never arrive for THIS drag (same lesson as
  // `SplitResizeHandle`'s review).
  const endDrag = useRef<(() => void) | null>(null);
  useEffect(() => () => endDrag.current?.(), []);

  const onPointerDown = useCallback(
    (event: ReactPointerEvent<HTMLElement>): void => {
      const target = targetRef.current;
      if (!target) return;
      event.preventDefault();
      startRef.current?.();
      // Not implemented in jsdom (the test environment) — real browsers
      // always have it, but the drag still works fine without it either way.
      event.currentTarget.setPointerCapture?.(event.pointerId);
      endDrag.current?.(); // a stray previous drag's listeners, just in case
      let latest = valueRef.current;
      // Measured once, for the whole drag — see `targetRef`.
      const rect = target.getBoundingClientRect();
      // Only the pointer that started the drag drives it — on touch devices a
      // second finger's moves (or lifts) must not yank or end the divider.
      const dragPointer = event.pointerId;
      // The live path coalesces to one DOM write per frame: pointer events can
      // arrive several times per frame on a high-rate pointer, and every write
      // past the first in a frame is invisible work.
      let frame: number | null = null;
      const live = liveRef.current;
      // A `separator` SHOULD report its current value, and the live path no longer
      // re-renders the element that carries `aria-valuenow` — so the drag keeps
      // that attribute honest itself, on the same once-per-frame cadence.
      const handle = event.currentTarget;
      const flush = (): void => {
        frame = null;
        liveRef.current?.(latest);
        const span = max - min;
        handle.setAttribute(
          "aria-valuenow",
          String(span === 0 ? 0 : Math.round(((latest - min) / span) * 100)),
        );
      };
      const move = (moveEvent: PointerEvent): void => {
        if (moveEvent.pointerId !== dragPointer) return;
        const pos = axis === "column" ? moveEvent.clientX : moveEvent.clientY;
        const raw = fromPointerRef.current(pos, rect);
        if (live && typeof requestAnimationFrame !== "undefined") {
          // No `setValue`: the caller paints this frame itself, and React learns
          // the final value once, in `end`.
          desired.current = raw;
          latest = clampRef.current(raw);
          if (frame === null) frame = requestAnimationFrame(flush);
          return;
        }
        latest = request(raw);
      };
      const end = (endEvent?: PointerEvent): void => {
        // Called with no event by the unmount/stray-drag cleanup — that always
        // ends the drag; a pointerup/cancel from a DIFFERENT pointer doesn't.
        if (endEvent && endEvent.pointerId !== dragPointer) return;
        document.removeEventListener("pointermove", move);
        document.removeEventListener("pointerup", end);
        document.removeEventListener("pointercancel", end);
        endDrag.current = null;
        if (frame !== null && typeof cancelAnimationFrame !== "undefined") {
          cancelAnimationFrame(frame);
          // What that frame would have painted: React writes nothing when the drag ends on the
          // value it started from.
          flush();
        }
        // Commit to React exactly once. `request` (not a bare `setValue`) so the
        // re-fit effect's `desired` stays the value the user actually asked for.
        request(desired.current);
        persistRef.current(latest);
      };
      document.addEventListener("pointermove", move);
      document.addEventListener("pointerup", end);
      // A mid-drag pointercancel (e.g. the OS/browser reclaims the pointer —
      // touch scroll takeover, a system gesture) must end the drag exactly
      // like pointerup, or the listeners (and the drag) would otherwise hang
      // around indefinitely, and the last-seen value would never persist.
      document.addEventListener("pointercancel", end);
      endDrag.current = end;
    },
    [axis, max, min, request, targetRef],
  );

  const onDoubleClick = useCallback((): void => {
    startRef.current?.();
    const next = request(defaultValue);
    liveRef.current?.(next);
    persistRef.current(next);
  }, [defaultValue, request]);

  const onKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLElement>): void => {
      // The keys name where the SEPARATOR moves; a reverse-anchored pane (its
      // handle on its near edge) therefore shrinks as the separator moves
      // right/down. See `direction`.
      const towardsStart = axis === "column" ? "ArrowLeft" : "ArrowUp";
      const towardsEnd = axis === "column" ? "ArrowRight" : "ArrowDown";
      const grows = direction === "reverse" ? towardsStart : towardsEnd;
      const shrinks = direction === "reverse" ? towardsEnd : towardsStart;
      let next: number | null = null;
      if (event.key === shrinks) next = value - step;
      else if (event.key === grows) next = value + step;
      else if (event.key === "Home") next = min;
      else if (event.key === "End") next = max;
      if (next === null) return;
      event.preventDefault();
      startRef.current?.();
      const applied = request(next);
      // Keep the imperatively-written property in step with the committed value:
      // a drag leaves the live var set, and a keyboard nudge straight afterwards
      // must not be overwritten by that stale inline value.
      liveRef.current?.(applied);
      persistRef.current(applied);
    },
    [axis, direction, max, min, request, step, value],
  );

  const percent = max === min ? 0 : Math.round(((value - min) / (max - min)) * 100);

  const handleProps = useMemo(
    (): UsePaneResizeResult["handleProps"] => ({
      role: "separator",
      "aria-orientation": axis === "column" ? "vertical" : "horizontal",
      "aria-valuenow": percent,
      "aria-valuemin": 0,
      "aria-valuemax": 100,
      tabIndex: 0,
      onPointerDown,
      onDoubleClick,
      onKeyDown,
    }),
    [axis, percent, onPointerDown, onDoubleClick, onKeyDown],
  );

  return { value, handleProps };
};
