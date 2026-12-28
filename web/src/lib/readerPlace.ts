// The reader's place: which anchor the diff pane holds across a layout change,
// and when it may be re-captured. Pure rules over events; `useReaderPlace`
// feeds it DOM events and carries out its commands.

import { isTypingTarget, type KeyTarget } from "./keyTarget.ts";
import { STICKY_TOLERANCE_PX, type CapturedContext } from "./panels.ts";

/** What the hook must do after an event. */
export type PlaceCommand =
  | "capture"
  | "align"
  /** Scroll the pane back to `PlaceState.heldTop`. */
  | "hold-position"
  /** Align before the next paint: the frames after it run until the place stays put. */
  | "align-next-frame"
  | "centre-focus"
  | "none"
  /** A Back/Forward restore holds its anchor where it was asked (spec 2026-10-05 §3.7). */
  | "restored"
  /** A restore's window passed without its anchor settling. */
  | "restore-failed";

/** A pane toggle or resize relays out within a frame or two; it needs only
 * enough window to cover the re-wrap that follows. */
export const LAYOUT_CORRECTION_MS = 600;

/** Frames in a row with the restore anchor within half a pixel before a restore is done. */
export const RESTORE_QUIET_FRAMES = 3;

/** How close the restore anchor must be to its saved offset, in pixels. */
const RESTORE_TOLERANCE_PX = 0.5;

export interface PlaceState {
  /**
   * The open correction session, until when layout changes are aligned to the place. `withRows`
   * while changed rows are still to be aligned: the content's height may not say so, and a dock
   * that changes the pane's height meanwhile stops the frames that would.
   */
  readonly session: { readonly until: number; readonly withRows?: true } | null;
  /** The scroll position the pane's own last alignment left: its scroll event is not the reader's. */
  readonly ownScrollTop: number | null;
  /** Whether a place has been captured on this document yet. */
  readonly hasPlace: boolean;
  /**
   * An intent is waiting for data it asked for (a context or whitespace change
   * re-fetches the diff) and the reader has not moved since. When the data
   * lands after the session has lapsed, the place is still the reader's, so it
   * is aligned then.
   */
  readonly awaitingData: boolean;
  /**
   * A Back/Forward restore in progress: until it is done, the place is the
   * saved one, so nothing re-captures over it (a focus change, a scroll, a
   * resize). `quiet` counts frames in a row with the anchor in place.
   */
  readonly restore: { readonly until: number; readonly quiet: number } | null;
  /**
   * How often the reader's place was taken from under a hold: by their gesture,
   * a landing, a restore or another document. It only ever rises, so a hold
   * that remembers the count it began at knows whether it still stands. A
   * session running out doesn't count: a paused drag goes on holding.
   */
  readonly cancellations: number;
  /** Until when a change of the pane's height is answered with `heldTop`; 0 with no hold. */
  readonly holdUntil: number;
  /**
   * The scroll position the dock's changes keep. It outlives its hold, so opening the dock again
   * returns what the document's end took. Dropped when the reader or the content moves the text.
   */
  readonly heldTop: number | null;
}

/** The place as the pane shows it now. */
export interface HeldPlace extends CapturedContext {
  /** The dock covers the focused line, which was in view: it is not to be brought back into view. */
  readonly focusCovered?: boolean;
}

/** Where a line of `place` that is seen whole starts, at the earliest: below the sticky headers. */
export const wholeFrom = ({ stickyPx = 0 }: CapturedContext): number =>
  stickyPx - STICKY_TOLERANCE_PX;

/**
 * What of `place` a pane `height` px tall shows, its text moved down by `shift`. What starts at or
 * below the pane's end is dropped; a focused line there is covered. Lines that moved above the
 * pane, or under its sticky headers, come last, and a focused line there is no longer in view.
 */
export const cutPlace = (place: HeldPlace, height: number, shift = 0): HeldPlace => {
  const shown = <T extends { readonly offsetTop: number }>(items: readonly T[]): T[] =>
    items
      .map((item) => ({ ...item, offsetTop: item.offsetTop + shift }))
      .filter((item) => item.offsetTop < height);
  const { thread, nextSection, covered: underHeaders, ...rest } = place;
  const focused = (place.focusedOffsetTop ?? 0) + shift;
  const covered = place.focusedInView && focused >= height;
  const top = wholeFrom(place);
  const above = shift < 0 && focused < top;
  const anchors = shown(place.anchors);
  const section = (place.sectionOffsetTop ?? 0) + shift;
  const [shownThread] = thread ? shown([thread]) : [];
  const [shownNext] = nextSection ? shown([nextSection]) : [];
  const [shownUnder] = underHeaders ? shown([underHeaders]) : [];
  return {
    ...rest,
    ...(shownThread ? { thread: shownThread } : {}),
    ...(shownNext ? { nextSection: shownNext } : {}),
    ...(shownUnder ? { covered: shownUnder } : {}),
    ...(covered ? { focusCovered: true } : {}),
    focusedInView: place.focusedInView && !covered && !above,
    focusedOffsetTop: place.focusedOffsetTop === null ? null : focused,
    visibleSectionPath: section < height ? (place.visibleSectionPath ?? null) : null,
    sectionOffsetTop: section,
    anchors: [
      ...anchors.filter(({ offsetTop }) => offsetTop >= top),
      ...anchors.filter(({ offsetTop }) => offsetTop < top),
    ],
  };
};

export const INITIAL_PLACE: PlaceState = {
  session: null,
  ownScrollTop: null,
  hasPlace: false,
  awaitingData: false,
  restore: null,
  cancellations: 0,
  holdUntil: 0,
  heldTop: null,
};

export type PlaceEvent =
  /** A scroll event on the pane: the reader, the browser, or the pane's own write. */
  | {
      kind: "scroll";
      scrollTop: number;
      /** The browser moved the pane up to its new end, the content having shrunk. */
      clamped?: boolean;
    }
  /** The focused line changed (a gutter click). */
  | { kind: "focus" }
  /** The content's height changed (sections, chunks, threads, re-wraps). */
  | { kind: "content-resized" }
  /**
   * The pane's own height changed (the dock below it opened, closed or was
   * dragged). Nothing re-wraps, but the browser clamps a pane that grows past
   * the document's end, and doesn't give that back when it shrinks again.
   */
  | { kind: "viewport-resized"; withContent: boolean }
  /** The dock is about to change the pane's height, which is scrolled to `scrollTop`. */
  | { kind: "hold"; windowMs: number; scrollTop: number }
  /** A layout change the reader did not scroll through. */
  | { kind: "intent"; windowMs: number }
  /**
   * Keep (or open) the session for a layout change that has not reached
   * layout yet, such as a drag frame: its re-wrap is aligned when the resize
   * observer sees it, after layout, so no read is forced now.
   */
  | { kind: "extend"; windowMs: number }
  /**
   * The file's code-row model changed under the reader without an intent of
   * theirs: context rows spliced in around a hidden thread, a diff refetched
   * after a push. The rows are the machine's to hold, not the place keeper's
   * (which owns only non-row blocks).
   */
  | { kind: "rows-changed"; windowMs: number }
  /** Wheel, touch, pointer or a scroll key: the reader is driving. */
  | { kind: "gesture" }
  /**
   * A programmatic landing positions the reader (a find reveal): any
   * correction session or restore ends, so it cannot pull the reader back
   * to the place it held. Not the reader's gesture: nothing they asked for
   * is revoked.
   */
  | { kind: "release" }
  /**
   * The frame after an idle content resize: the geometry has settled, so the
   * place may be re-captured, unless a session opened in the meantime.
   */
  | { kind: "settled" }
  /** The last intent re-fetches data (see `PlaceState.awaitingData`). */
  | { kind: "awaiting-data" }
  /** That data has arrived and rendered; `windowMs` is the window it opens if still awaited. */
  | { kind: "data-arrived"; windowMs: number }
  /** The pane wrote `scrollTop` to align; `scrollTop` is the value it reads back. */
  | { kind: "aligned"; scrollTop: number }
  /** The content was aligned, moved or not: a hold keeps this position from now on. */
  | { kind: "followed"; scrollTop: number }
  /** The hook captured the place. */
  | { kind: "captured" }
  /** A reconcile frame. */
  | { kind: "tick" }
  /** The reconcile frames found nothing left to move. */
  | { kind: "converged" }
  /** A different document (file, scope, PR). */
  | { kind: "navigate" }
  /** A Back/Forward restore begins: the installed place is the saved one. */
  | { kind: "restore-begin"; windowMs: number }
  /** How far the restore anchor is from its saved offset after an alignment (Infinity: not there yet). */
  | { kind: "restore-error"; px: number }
  /** The restore is called off (a newer command, the reader moving). */
  | { kind: "restore-cancel" };

type Result = { state: PlaceState; command: PlaceCommand };

const none = (state: PlaceState): Result => ({ state, command: "none" });

/** Closes a session whose window has passed: no session outlives it just because no frame ran. */
const expire = (state: PlaceState, now: number): PlaceState =>
  state.session !== null && now > state.session.until ? { ...state, session: null } : state;

/** The place is no longer the one a hold began with (see `PlaceState.cancellations`). */
const cancelled = (state: PlaceState) => ({
  cancellations: state.cancellations + 1,
  holdUntil: 0,
  heldTop: null,
});

export const step = (current: PlaceState, event: PlaceEvent, now: number): Result => {
  const state = expire(current, now);
  if (state.restore !== null) return stepRestoring(state, event, now);
  switch (event.kind) {
    case "scroll":
      if (state.ownScrollTop === event.scrollTop) return none(state);
      // During a session the browser may also clamp the pane to content that
      // shrank. Any other scroll took the reader somewhere without a
      // gesture (focus moving to a control, the browser's find): holding on
      // would pull them straight back.
      if (state.session !== null && event.clamped) return none(state);
      return {
        state: {
          ...state,
          session: null,
          ownScrollTop: null,
          awaitingData: false,
          heldTop: null,
          ...(state.session !== null ? cancelled(state) : {}),
        },
        command: "capture",
      };
    case "focus":
      return { state: { ...state, awaitingData: false }, command: "capture" };
    case "settled":
      return state.session !== null ? none(state) : { state, command: "capture" };
    case "awaiting-data":
      return none({ ...state, awaitingData: true });
    case "data-arrived":
      if (!state.awaitingData) return none(state);
      if (state.session !== null) return none({ ...state, awaitingData: false });
      return {
        state: { ...state, awaitingData: false, session: { until: now + event.windowMs } },
        command: state.hasPlace ? "align" : "none",
      };
    case "content-resized":
      return state.session !== null
        ? { state, command: "align" }
        : { state: { ...state, heldTop: null }, command: "capture" };
    case "viewport-resized":
      return { state, command: now <= state.holdUntil ? "hold-position" : "none" };
    case "hold":
      return none({
        ...state,
        session: {
          ...state.session,
          until: Math.max(state.session?.until ?? 0, now + event.windowMs),
        },
        holdUntil: now + event.windowMs,
        heldTop: state.heldTop ?? event.scrollTop,
      });
    case "intent": {
      const until = Math.max(state.session?.until ?? 0, now + event.windowMs);
      return {
        state: { ...state, session: { ...state.session, until } },
        command: state.hasPlace ? "align" : "centre-focus",
      };
    }
    case "extend":
      return none({
        ...state,
        session: {
          ...state.session,
          until: Math.max(state.session?.until ?? 0, now + event.windowMs),
        },
      });
    case "rows-changed": {
      // No place yet: nothing to hold, and no focused line to jump to either.
      if (!state.hasPlace) return none(state);
      const until = Math.max(state.session?.until ?? 0, now + event.windowMs);
      // An open session aligns when the content's height changes. It may not have: a push can take
      // as many rows from below the reader as it adds above. The frame does it, once for however
      // many files' rows changed.
      return {
        state: { ...state, session: { until, withRows: true } },
        command: state.session !== null ? "align-next-frame" : "align",
      };
    }
    case "converged":
      return none(
        state.session?.withRows ? { ...state, session: { until: state.session.until } } : state,
      );
    case "gesture":
    case "release":
      return none({ ...state, session: null, awaitingData: false, ...cancelled(state) });
    case "aligned":
      return none({ ...state, ownScrollTop: event.scrollTop });
    case "followed":
      return none({ ...state, heldTop: now <= state.holdUntil ? event.scrollTop : null });
    case "captured":
      return none({ ...state, hasPlace: true });
    case "tick":
      return state.session !== null ? { state, command: "align" } : none(state);
    case "navigate":
      return none({ ...INITIAL_PLACE, ...cancelled(state) });
    case "restore-begin":
      return {
        state: {
          ...state,
          hasPlace: true,
          awaitingData: false,
          session: { until: now + event.windowMs },
          restore: { until: now + event.windowMs, quiet: 0 },
          ...cancelled(state),
        },
        command: "align",
      };
    case "restore-error":
    case "restore-cancel":
      return none(state);
    default: {
      // Exhaustive: a new event kind fails typecheck here until it has a rule.
      const unhandled: never = event;
      return unhandled;
    }
  }
};

/**
 * The rules while a restore holds the place: it is the saved place, so nothing
 * re-captures; every layout change and frame aligns it; the anchor's measured
 * error decides when it is done; its window bounds how long it may try.
 */
const stepRestoring = (state: PlaceState, event: PlaceEvent, now: number): Result => {
  const restore = state.restore!;
  const failed = (): Result => ({
    state: { ...state, restore: null, session: null },
    command: "restore-failed",
  });
  switch (event.kind) {
    case "restore-error": {
      const quiet = Math.abs(event.px) <= RESTORE_TOLERANCE_PX ? restore.quiet + 1 : 0;
      if (quiet >= RESTORE_QUIET_FRAMES) {
        return { state: { ...state, restore: null, session: null }, command: "restored" };
      }
      if (now > restore.until) return failed();
      return { state: { ...state, restore: { ...restore, quiet } }, command: "align" };
    }
    case "tick":
    case "content-resized":
      return now > restore.until ? failed() : { state, command: "align" };
    case "gesture":
    case "release":
    case "restore-cancel":
    case "navigate":
      return none({
        ...state,
        restore: null,
        session: null,
        awaitingData: false,
        ...cancelled(state),
      });
    case "aligned":
      return none({ ...state, ownScrollTop: event.scrollTop });
    case "restore-begin":
      return {
        state: {
          ...state,
          session: { until: now + event.windowMs },
          restore: { until: now + event.windowMs, quiet: 0 },
          ...cancelled(state),
        },
        command: "align",
      };
    default:
      // focus, scroll, settled, captured, intent, extend, hold, viewport-resized,
      // followed, rows-changed, awaiting-data, data-arrived: the saved place stays.
      return none(state);
  }
};

const SCROLL_KEYS: ReadonlySet<string> = new Set([
  "PageUp",
  "PageDown",
  "Home",
  "End",
  " ",
  "ArrowUp",
  "ArrowDown",
]);

/**
 * Whether a key press scrolls the pane: a scroll key not typed into an editor
 * (which scrolls itself) and not taken by a focused control — Space presses a
 * button or toggles a checkbox, the arrows move a radio group's selection, and
 * a range slider takes every scroll key to move its value. After a click on a
 * reviewed checkbox, PageDown and the arrows still scroll.
 */
export const isPaneScrollKey = (key: string, target: KeyTarget | null): boolean => {
  if (!SCROLL_KEYS.has(key)) return false;
  if (!target) return true;
  if (isTypingTarget(target)) return false;
  if (target.role === "separator" || target.getAttribute?.("role") === "separator") return false;
  const tag = target.tagName ?? "";
  if (tag === "INPUT" && target.type === "range") return false;
  if (key === " " && (tag === "INPUT" || tag === "BUTTON")) return false;
  return !(tag === "INPUT" && target.type === "radio" && key.startsWith("Arrow"));
};
