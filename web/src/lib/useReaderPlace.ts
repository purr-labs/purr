// Holds the reader's place in the diff pane. `lib/readerPlace.ts` decides what
// each event means; this hook turns DOM events into those events and carries
// out the commands.
//
// A change of the pane's height (the dock) and a change of its content are answered apart:
// - Height: the pane keeps its scroll position, never a line. The position outlives the hold, so
//   what the document's end took is given back, until the reader scrolls or content is aligned.
// - Content: the pane keeps the line the reader sees, from the last captured place cut to the
//   pane's height (`cutPlace`). Once content was aligned on a cut place, that is the place.
// The place is captured again when the dock is about to change and once its change has settled,
// not in between (save when the pane went back past every line it names), not while a session or a restore runs, and not while none of its lines is
// mounted and the pane shows placeholders. Lines that are gone for good don't keep it.

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, type RefObject } from "react";

import type { DiffHunk } from "@purr/api-types";

import { registerPane } from "../navRegistry.ts";
import { ackRequest, cancelNav, currentNav } from "../navTransaction.ts";
import { useUi, type RestoreIntent } from "../store.ts";
import type { RestoreAnchor } from "./visitList.ts";
import { cssEscape } from "./cssEscape.ts";
import { nearestLeft } from "./nearestPlace.ts";
import {
  captureContextAnchors,
  panelAnchors,
  queryLineElement,
  scrollMemory,
  STICKY_TOLERANCE_PX,
  stickyTopEdge,
  type CapturedContext,
  type VisibleAnchor,
} from "./panels.ts";
import {
  INITIAL_PLACE,
  LAYOUT_CORRECTION_MS,
  cutPlace,
  isPaneScrollKey,
  step,
  type HeldPlace,
  type PlaceEvent,
  type PlaceState,
  wholeFrom,
} from "./readerPlace.ts";

/** Consecutive frames needing no meaningful scroll correction before the
 * anchor reconciler considers the geometry settled and stands down. Two rather
 * than one so a single quiet frame in the middle of an avalanche of mounting
 * sections does not end the loop early. */
export const RECONCILE_QUIET_FRAMES = 2;

/** How long a Back/Forward restore may take to hold its anchor in place. */
export const RESTORE_WINDOW_MS = 4000;

/** The saved context reshaped so the alignment's own priorities pick exactly `anchor`. */
const restoreContext = (saved: HeldPlace, anchor: RestoreAnchor): CapturedContext => {
  const { focusCovered: _, ...context } = saved;
  if (anchor.kind === "focus") return context;
  if (anchor.kind === "thread") return { ...context, focusedInView: false };
  const row = { key: anchor.key, sectionPath: anchor.sectionPath, offsetTop: anchor.offsetTop };
  return {
    ...context,
    focusedInView: false,
    thread: undefined,
    visibleSectionPath: null,
    nextSection: undefined,
    anchors: anchor.covered ? [] : [row],
    covered: anchor.covered ? row : undefined,
  };
};

/** The restore anchor's element in the pane, scoped to its own section. */
const anchorElement = (root: HTMLElement, anchor: RestoreAnchor): HTMLElement | null => {
  const section = anchor.sectionPath
    ? `[data-section-path="${cssEscape(anchor.sectionPath)}"] `
    : "";
  if (anchor.kind === "thread") {
    return root.querySelector<HTMLElement>(`${section}[data-thread-id="${cssEscape(anchor.id)}"]`);
  }
  return queryLineElement(root, anchor.key, anchor.sectionPath);
};

/** Whether some of what the pane shows is still to be mounted. */
const showsPlaceholder = (root: HTMLElement): boolean => {
  const pane = root.getBoundingClientRect();
  return [...root.querySelectorAll("[data-place-placeholder]")].some((placeholder) => {
    const { top, bottom } = placeholder.getBoundingClientRect();
    return bottom > pane.top && top < pane.bottom;
  });
};

/** Scrolls by as much as the content above the pane moved: as the last line `place` names did. */
const followContent = (root: HTMLElement, paneTop: number, place: CapturedContext): void => {
  const last = place.anchors.toSorted((a, b) => b.offsetTop - a.offsetTop)[0];
  const el = last && queryLineElement(root, last.key, last.sectionPath);
  if (el) root.scrollTop += el.getBoundingClientRect().top - paneTop - last.offsetTop;
};

/** `performance.now()` where available (monotonic), else the wall clock. */
export const now = (): number =>
  typeof performance !== "undefined" && typeof performance.now === "function"
    ? performance.now()
    : Date.now();

/**
 * How long a context/view cycle keeps correcting for late geometry. Folder
 * sections fetch and mount over seconds, and each arrival moves content above
 * the anchor, so the window has to outlast them. A user scroll gesture closes
 * the session well before this.
 */
export const CONTEXT_CORRECTION_MS = 4000;

/**
 * Where the anchor element goes, from the pane's top: where it was, unless the sticky headers over
 * it there (`stickyTopEdge`) would now cover it. They can be taller than they were (a
 * toolbar that came), and an element can have shrunk (a collapsed thread, a line no longer
 * wrapped): it then lands directly below them. A row that was already reaching out from under them
 * stays where it was while any of it still shows, and one they covered whole (`stickyPx` null) goes
 * back under them. Shared by `alignTargetInView` and `reconcile`'s restore error check so alignment
 * and convergence never disagree (AGENTS.md §5).
 */
const effectiveAnchorOffsetTop = (
  containerEl: HTMLElement,
  containerRect: DOMRect,
  targetEl: Element,
  targetHeight: number,
  rawOffsetTop: number,
  stickyPx: number | null,
): { offsetTop: number; visibleTop: number } => {
  if (stickyPx === null) return { offsetTop: rawOffsetTop, visibleTop: containerRect.top };
  // A section holds its own headers: nothing of it is under another's.
  const isSection = targetEl.hasAttribute("data-section-path");
  const scopeEl = targetEl.closest("[data-section-path]") ?? containerEl;
  const visibleTop = isSection
    ? containerRect.top
    : stickyTopEdge(scopeEl, containerRect, targetEl);
  const minOffsetTop = visibleTop - containerRect.top;
  const wasWhole = rawOffsetTop >= stickyPx - STICKY_TOLERANCE_PX;
  const covered = wasWhole
    ? rawOffsetTop < minOffsetTop - STICKY_TOLERANCE_PX
    : rawOffsetTop + targetHeight <= minOffsetTop;
  return { offsetTop: covered ? minOffsetTop : rawOffsetTop, visibleTop };
};

/**
 * How far down its document the first line of `place` moved that can still be seen where it was,
 * `shift` below its offset. `top` is what the pane was scrolled by with that place. The heads over
 * the lines are measured once, and then the one line.
 */
const movedBelow = (
  root: HTMLElement,
  { place, top }: { place: CapturedContext; top: number },
  shift: number,
): number => {
  const pane = root.getBoundingClientRect();
  const elementOf = ({ key, sectionPath }: VisibleAnchor): HTMLElement | null =>
    queryLineElement(root, key, sectionPath);
  const inPane = place.anchors.filter(
    ({ offsetTop }) => offsetTop + shift >= 0 && offsetTop + shift < pane.height,
  );
  const under = inPane.map(elementOf).find((line) => line !== null);
  if (!under) return 0;
  const heads = stickyTopEdge(under.closest("[data-section-path]") ?? root, pane, under) - pane.top;
  const isClear = ({ offsetTop }: VisibleAnchor): boolean =>
    offsetTop + shift >= heads - STICKY_TOLERANCE_PX;
  for (const anchor of [...inPane.filter(isClear), ...inPane]) {
    const line = elementOf(anchor);
    if (!line) continue;
    const { top: lineTop } = line.getBoundingClientRect();
    const moved = lineTop - pane.top + root.scrollTop - (anchor.offsetTop + top);
    // The pane scrolls by whole pixels.
    return Math.abs(moved) < 1 ? 0 : moved;
  }
  return 0;
};

export interface ReaderPlaceOptions {
  container: RefObject<HTMLDivElement | null>;
  active: boolean;
  focusLine: string | null;
  focusSectionPath: string | null;
  memoryKey: string;
  scrollSlot: string;
  hasContent: boolean;
  documentKey: string;
  /** Fired on every user scroll gesture: wheel, touch, pointer, and the pane scroll keys. */
  onGesture?: () => void;
  /** Fired when a Back/Forward restore finishes. */
  onRestored?: () => void;
}

/** The reader's place held through one layout change, however long it takes (a drag). */
export interface PlaceHold {
  /** Keeps holding, also after a pause; nothing once the reader scrolled or the pane went elsewhere. */
  extend(): void;
}

/** Gives a pane room at its end to be scrolled by `by`. */
export type MakeRoom = (by: number) => void;

export interface ReaderPlace {
  hold: (windowMs: number) => void;
  /** Keep the session open for a change that has not reached layout yet (a drag frame). */
  extend: (windowMs: number) => void;
  /** Before the dock changes the pane's height: holds its scroll position through that. */
  begin: (windowMs: number) => PlaceHold;
  /**
   * What is above the pane grew by `by` (or shrank, below 0) and is laid out, as is what changed
   * with it over the lines in the pane: these stay where they were on screen. Only at the
   * document's start can they not, with nothing to scroll back to, and at its end where `makeRoom`
   * gives none.
   */
  shift: (by: number, makeRoom?: MakeRoom) => void;
  /**
   * The file's code-row model changed without an intent (context spliced
   * around a hidden thread, a diff refetched): hold the place while the rows
   * settle. See `readerPlace.ts`'s `rows-changed`.
   */
  rowsChanged: () => void;
  /**
   * `path` now draws `hunks`: where that leaves none of the rows that were on screen, the nearest
   * one is held for them (`nearestLeft`). Its key, to be mounted, else null.
   */
  holdNearest: (path: string, hunks: readonly DiffHunk[]) => string | null;
  /** Rows took a placeholder's place: a place read before they were there may name none of them. */
  rowsMounted: () => void;
  /** The last intent re-fetches data; align when it lands, even after the window. */
  awaitData: () => void;
  /** The awaited data has rendered. */
  dataArrived: () => void;
  gesture: () => void;
  /** A programmatic landing takes the position: end any correction session or restore. */
  release: () => void;
  onScroll: (scrollTop: number) => void;
  placeRef: { readonly current: CapturedContext | null };
  /**
   * The place, for a render to read: null while the document it draws is not the one the place was
   * read in, whose place is only cleared once the new one is committed.
   */
  placeHere: () => CapturedContext | null;
  /** A correction session is open and has not lapsed (recycling waits it out). */
  inSession: () => boolean;
  /** The pane's clientWidth, from its one ResizeObserver; null before the first callback. */
  paneWidthRef: { readonly current: number | null };
}

export const useReaderPlace = (options: ReaderPlaceOptions): ReaderPlace => {
  const { container, active, focusLine, focusSectionPath, memoryKey, scrollSlot, hasContent } =
    options;
  const stateRef = useRef<PlaceState>(INITIAL_PLACE);
  const placeRef = useRef<HeldPlace | null>(null);
  /**
   * The place before it was cut to the pane's height, the scroll position its offsets are from, and
   * how far down of them the cut one's are.
   */
  const uncutRef = useRef<{ place: HeldPlace; top: number; shift: number } | null>(null);
  /** The Back/Forward restore this pane is carrying out, if any. */
  const restoreRef = useRef<{ intent: RestoreIntent } | null>(null);
  const onGestureRef = useRef(options.onGesture);
  onGestureRef.current = options.onGesture;
  const onRestoredRef = useRef(options.onRestored);
  onRestoredRef.current = options.onRestored;

  const setPlace = useCallback((place: HeldPlace, top: number): void => {
    placeRef.current = place;
    uncutRef.current = { place, top, shift: 0 };
  }, []);

  /** Captures the place. Unless the reader `moved`, a line the dock covers stays covered. */
  const capture = useCallback(
    (moved = false): void => {
      const node = container.current;
      if (!node) return;
      const captured = captureContextAnchors(
        node,
        active ? useUi.getState().focusLine : null,
        focusSectionPath,
      );
      const before = placeRef.current;
      const sameLine = before?.focusLine === captured.focusLine && !captured.focusedInView;
      const covered = !moved && sameLine && before.focusCovered === true;
      setPlace(covered ? { ...captured, focusCovered: true } : captured, node.scrollTop);
      panelAnchors.set(memoryKey, captured);
      stateRef.current = step(stateRef.current, { kind: "captured" }, now()).state;
    },
    [container, active, focusSectionPath, memoryKey, setPlace],
  );

  // alignTargetInView, moved from DiffPane.tsx unchanged, except that it
  // reports its final write as `aligned` (via a ref, so the callback does not
  // depend on `dispatch`) where it used to set `lastCapturedScrollTopRef`.
  const lastAlignDeltaRef = useRef(0);
  const dispatchRef = useRef<(event: PlaceEvent) => void>(() => {});
  /** The pane's position at its last scroll event or own write. */
  const lastTopRef = useRef<number | null>(null);
  /** Reports the pane's own write, so its scroll event does not read back as the reader's. */
  const ownWrite = useCallback((scrollTop: number): void => {
    lastTopRef.current = scrollTop;
    dispatchRef.current({ kind: "aligned", scrollTop });
  }, []);
  const signalGesture = (): void => {
    onGestureRef.current?.();
    dispatchRef.current({ kind: "gesture" });
  };
  const alignTargetInView = useCallback(
    (saved: HeldPlace): boolean => {
      if (!container.current) return false;
      let targetEl: HTMLElement | null = null;
      let targetOffsetTop: number | null = null;
      let preserveExactOffset = false;
      let wasCovered = false;

      // 1. Priority: line in focus ONLY IF IT WAS IN VIEW
      const focusTarget = (active ? useUi.getState().focusLine : null) ?? saved.focusLine;
      if (focusTarget && saved.focusedInView && saved.focusedOffsetTop !== null) {
        // No unscoped fallback. A `"SIDE:line"` key repeats across a folder
        // document, so widening the search to the whole container would find
        // the same line number in a different FILE and scroll there — the very
        // failure this anchor exists to prevent. If the row is not in its own
        // section yet (its chunk has not mounted), the reconciler simply tries
        // again on the next frame.
        targetEl = queryLineElement(container.current, focusTarget, saved.focusedSectionPath);
        if (targetEl) {
          targetOffsetTop = saved.focusedOffsetTop;
          preserveExactOffset = true;
        }
      }

      // 2. Priority: the thread card the reader was in (see `ThreadAnchor`).
      // Held at its exact offset, unless the card has shrunk so far (a
      // collapse) that it would sit wholly above the viewport there: then its
      // top goes to the viewport top, so the summary is what the reader sees.
      if (!targetEl && saved.thread) {
        const inSection = saved.thread.sectionPath
          ? `[data-section-path="${cssEscape(saved.thread.sectionPath)}"] `
          : "";
        const card = container.current.querySelector<HTMLElement>(
          `${inSection}[data-thread-id="${cssEscape(saved.thread.id)}"]`,
        );
        if (card) {
          targetEl = card;
          targetOffsetTop = saved.thread.offsetTop;
          preserveExactOffset = true;
        }
      }

      // 3. Priority: lines that were previously visible in view
      if (!targetEl && saved.anchors.length > 0) {
        for (const anchor of saved.anchors) {
          const candidate = queryLineElement(container.current, anchor.key, anchor.sectionPath);
          if (candidate) {
            targetEl = candidate;
            targetOffsetTop = anchor.offsetTop;
            preserveExactOffset = true;
            break;
          }
        }
      }

      // 4. Priority: visible section in Folder View if no code row matched (e.g. section header/placeholder in view)
      // The next one first, where only its header is on screen: the other's top is far above.
      if (!targetEl && saved.nextSection) {
        targetEl = container.current.querySelector<HTMLElement>(
          `[data-section-path="${cssEscape(saved.nextSection.path)}"]`,
        );
        if (targetEl) {
          targetOffsetTop = saved.nextSection.offsetTop;
          preserveExactOffset = true;
        }
      }
      if (!targetEl && saved.visibleSectionPath) {
        const sectionEl = container.current.querySelector<HTMLElement>(
          `[data-section-path="${cssEscape(saved.visibleSectionPath)}"]`,
        );
        if (sectionEl) {
          targetEl = sectionEl;
          if (saved.sectionOffsetTop !== null && saved.sectionOffsetTop !== undefined) {
            targetOffsetTop = saved.sectionOffsetTop;
            preserveExactOffset = true;
          }
        }
      }

      // With no section to hold (a restore of this very row, a file on its own): the row under the
      // headers, exactly where it was.
      if (!targetEl && saved.covered) {
        targetEl = queryLineElement(
          container.current,
          saved.covered.key,
          saved.covered.sectionPath,
        );
        if (targetEl) {
          targetOffsetTop = saved.covered.offsetTop;
          preserveExactOffset = true;
          wasCovered = true;
        }
      }

      // 5. Fallback: line in focus even if previously out of view. Scoped to
      // its own file for the same reason as priority 1 — an unscoped match
      // here scrolled to a same-numbered line in a different file, which in a
      // folder document is a jump of thousands of pixels. Not a line the dock covers:
      // the reader was looking at what is above it.
      if (!targetEl && focusTarget && !saved.focusCovered) {
        targetEl = queryLineElement(container.current, focusTarget, saved.focusedSectionPath);
      }

      if (targetEl) {
        const containerRect = container.current.getBoundingClientRect();
        if (preserveExactOffset && targetOffsetTop !== null && containerRect.height > 0) {
          const elRect = targetEl.getBoundingClientRect();
          const { offsetTop: effectiveOffsetTop, visibleTop } = effectiveAnchorOffsetTop(
            container.current,
            containerRect,
            targetEl,
            elRect.height,
            targetOffsetTop,
            wasCovered ? null : (saved.stickyPx ?? 0),
          );
          const newOffset = elRect.top - containerRect.top;
          const delta = newOffset - effectiveOffsetTop;
          // A zero delta writes nothing: no scroll event, no scroll-anchoring pass.
          if (delta !== 0) container.current.scrollTop += delta;
          // How far this pass had to move things. The reconciler reads it to
          // decide whether the geometry has settled; a residual near zero means
          // the anchor is where it was asked to be and the loop can stop.
          lastAlignDeltaRef.current = delta;
          // (Neither the pane nor the height of what sticks to its top moved with the scroll.)
          const afterRect = targetEl.getBoundingClientRect();
          if (afterRect.bottom <= visibleTop || afterRect.top >= containerRect.bottom) {
            targetEl.scrollIntoView({ block: "center" });
            lastAlignDeltaRef.current = Infinity;
          }
        } else {
          // No usable geometry (jsdom, a zero-height pane) or no remembered
          // offset: centring is the only meaningful answer, and it is not a
          // measurable correction, so the reconciler must not treat it as
          // convergence evidence either way.
          targetEl.scrollIntoView({ block: "center" });
          lastAlignDeltaRef.current = 0;
        }
        scrollMemory.set(scrollSlot, container.current.scrollTop);
        // Our own write must not read back as a user scroll on the next scroll
        // event. Without this the handler re-captured the anchor from the
        // POST-correction position, so each pass re-based the target it was
        // converging on and repeated corrections drifted.
        ownWrite(container.current.scrollTop);
        return true;
      }
      lastAlignDeltaRef.current = 0;
      return false;
    },
    [active, scrollSlot, container, ownWrite],
  );

  const centreFocus = useCallback((): void => {
    const node = container.current;
    const focus = active ? useUi.getState().focusLine : null;
    if (!node || !focus) return;
    const line = queryLineElement(node, focus, focusSectionPath);
    if (!line) return;
    line.scrollIntoView({ block: "center" });
    // Where the line is now is the place the session holds.
    capture(true);
    ownWrite(node.scrollTop);
  }, [container, active, focusSectionPath, capture, ownWrite]);

  /** Holds the line the reader sees, or a restore's. Answers how far the pane had to move. */
  const alignContent = useCallback((): number => {
    const node = container.current;
    if (!node || !placeRef.current) return 0;
    const before = node.scrollTop;
    const restoring = restoreRef.current !== null;
    alignTargetInView(placeRef.current);
    const { scrollTop } = node;
    if (!restoring) {
      // Where the pane was asked to be: its end may have kept it from there.
      const delta = lastAlignDeltaRef.current;
      setPlace(placeRef.current, Number.isFinite(delta) ? before + delta : scrollTop);
      dispatchRef.current({ kind: "followed", scrollTop });
    }
    return Math.abs(scrollTop - before);
  }, [container, alignTargetInView, setPlace]);

  // The reconcile loop, moved from DiffPane.tsx. `reconcile` now dispatches a
  // `tick` and aligns when told to, instead of reading `correctionRef` and the
  // pending/latest anchor refs; `endCorrection` only stops the loop (the
  // session lives in `stateRef`).
  const reconcileFrameRef = useRef<number | null>(null);
  const scheduledRef = useRef(false);
  const quietFramesRef = useRef(0);

  const stopLoop = useCallback((): void => {
    scheduledRef.current = false;
    quietFramesRef.current = 0;
    if (reconcileFrameRef.current !== null && typeof cancelAnimationFrame !== "undefined") {
      cancelAnimationFrame(reconcileFrameRef.current);
    }
    reconcileFrameRef.current = null;
  }, []);

  /**
   * Ends this pane's restore: answers it to the command that asked (which
   * drops its pin and intent when it moves on or ends).
   */
  const finishRestoreRef = useRef<(ok: boolean) => void>(() => {});
  finishRestoreRef.current = (ok: boolean): void => {
    const restoring = restoreRef.current;
    if (!restoring) return;
    restoreRef.current = null;
    ackRequest(restoring.intent.id, ok);
    onRestoredRef.current?.();
  };

  const reconcile = useCallback((): void => {
    scheduledRef.current = false;
    reconcileFrameRef.current = null;
    const node = container.current;
    const { state, command } = step(stateRef.current, { kind: "tick" }, now());
    stateRef.current = state;
    if (command === "restore-failed") {
      finishRestoreRef.current(false);
      stopLoop();
      return;
    }
    if (command !== "align" || !node || !placeRef.current) {
      stopLoop();
      return;
    }
    const moved = alignContent();
    const restoring = restoreRef.current;
    if (restoring) {
      // A restore is done by its anchor's measured error, not by the scroll
      // having stopped moving: one read of the anchor and the pane per frame.
      const anchor = restoring.intent.place.anchor;
      const element = anchorElement(node, anchor);
      let px = Number.POSITIVE_INFINITY;
      if (element) {
        const nodeRect = node.getBoundingClientRect();
        if (nodeRect.height <= 0) {
          // No usable layout geometry (jsdom, zero-height pane): once the
          // element has mounted and `scrollIntoView` ran, the restore is done.
          px = 0;
        } else {
          const elRect = element.getBoundingClientRect();
          const { offsetTop: desiredOffsetTop, visibleTop } = effectiveAnchorOffsetTop(
            node,
            nodeRect,
            element,
            elRect.height,
            anchor.offsetTop,
            anchor.kind === "row" && anchor.covered
              ? null
              : (restoring.intent.place.context.stickyPx ?? 0),
          );
          const rawPx = elRect.top - nodeRect.top - desiredOffsetTop;
          if (Math.abs(rawPx) <= 0.5) {
            px = rawPx;
          } else {
            const inView = elRect.bottom > visibleTop && elRect.top < nodeRect.bottom;
            const maxScroll = Math.max(0, node.scrollHeight - node.clientHeight);
            const clampedAtTop = rawPx < 0 && node.scrollTop <= 0.5;
            const clampedAtBottom = rawPx > 0 && node.scrollTop >= maxScroll - 0.5;
            if (inView && clampedAtTop) {
              const firstPh = node.querySelector("[data-place-placeholder]");
              const phAbove =
                firstPh !== null &&
                (firstPh.compareDocumentPosition(element) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0;
              px = phAbove ? rawPx : 0;
            } else if (inView && clampedAtBottom) {
              const allPh = node.querySelectorAll("[data-place-placeholder]");
              const lastPh = allPh.length > 0 ? allPh[allPh.length - 1]! : null;
              const phBelow =
                lastPh !== null &&
                (lastPh.compareDocumentPosition(element) & Node.DOCUMENT_POSITION_PRECEDING) !== 0;
              px = phBelow ? rawPx : 0;
            } else {
              px = rawPx;
            }
          }
        }
      }
      const result = step(stateRef.current, { kind: "restore-error", px }, now());
      stateRef.current = result.state;
      if (result.command === "restored" || result.command === "restore-failed") {
        finishRestoreRef.current(result.command === "restored");
        stopLoop();
        return;
      }
      if (typeof requestAnimationFrame !== "undefined") {
        scheduledRef.current = true;
        reconcileFrameRef.current = requestAnimationFrame(reconcile);
      }
      return;
    }
    const settled = moved < 1 || lastAlignDeltaRef.current === Infinity;
    quietFramesRef.current = settled ? quietFramesRef.current + 1 : 0;
    // Converged: stop the loop; the session stays open until its window
    // passes, so late content (a folder section landing seconds later) is
    // still aligned when it resizes the document.
    if (quietFramesRef.current >= RECONCILE_QUIET_FRAMES) {
      stopLoop();
      return;
    }
    if (typeof requestAnimationFrame !== "undefined") {
      scheduledRef.current = true;
      reconcileFrameRef.current = requestAnimationFrame(reconcile);
    }
  }, [container, alignContent, stopLoop]);

  const runLoop = useCallback((): void => {
    quietFramesRef.current = 0;
    if (scheduledRef.current) return;
    if (typeof requestAnimationFrame === "undefined") {
      reconcile();
      return;
    }
    scheduledRef.current = true;
    reconcileFrameRef.current = requestAnimationFrame(reconcile);
  }, [reconcile]);

  /**
   * An idle content resize (a section mounting, a thread arriving) re-captures
   * the place, but one frame later, and only if no scroll captured in between:
   * during a scroll every frame already captures from its scroll event, and a
   * second capture from the resize that the scroll caused would double the
   * layout reads of every scroll frame.
   */
  const idleCaptureRef = useRef<number | null>(null);
  const cancelIdleCapture = (): void => {
    if (idleCaptureRef.current !== null && typeof cancelAnimationFrame !== "undefined") {
      cancelAnimationFrame(idleCaptureRef.current);
    }
    idleCaptureRef.current = null;
  };

  const captureWhenIdle = useCallback((): void => {
    if (idleCaptureRef.current !== null || typeof requestAnimationFrame === "undefined") return;
    idleCaptureRef.current = requestAnimationFrame(() => {
      idleCaptureRef.current = null;
      // Through the rules: a session that opened meanwhile keeps its place.
      dispatchRef.current({ kind: "settled" });
    });
  }, []);

  const inSession = useCallback((): boolean => {
    const session = stateRef.current.session;
    return session !== null && now() <= session.until;
  }, []);

  /** Captures the place for the dock, unless its lines are only unmounted (see the top of this file). */
  const captureMounted = useCallback((): void => {
    const node = container.current;
    const place = placeRef.current;
    if (!node || !place) return;
    const mounted = place.anchors.some(
      ({ key, sectionPath }) => queryLineElement(node, key, sectionPath) !== null,
    );
    if (mounted || !showsPlaceholder(node)) capture();
  }, [container, capture]);
  const recapture = useCallback((): void => {
    if (!inSession()) captureMounted();
  }, [captureMounted, inSession]);
  const recaptureRef = useRef(recapture);
  recaptureRef.current = recapture;

  const settleRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const recaptureOnceSettled = useCallback((): void => {
    clearTimeout(settleRef.current);
    const wait = (stateRef.current.session?.until ?? 0) - now() + 1;
    if (inSession()) settleRef.current = setTimeout(recaptureOnceSettled, wait);
    else recaptureRef.current();
  }, [inSession]);

  const holdPosition = useCallback(
    (withContent: boolean): void => {
      const node = container.current;
      const top = stateRef.current.heldTop;
      if (!node || top === null) return;
      // The loop is for content still settling, which restarts it.
      stopLoop();
      if (node.scrollTop !== top) node.scrollTop = top;
      // Content that changed too may have clamped the pane: that is not the dock's shift.
      const shownTop = withContent ? Math.max(0, top) : node.scrollTop;
      const pane = node.getBoundingClientRect();
      const uncut = uncutRef.current;
      if (uncut) {
        const shift = uncut.top - shownTop;
        const cut = cutPlace(uncut.place, pane.height, shift);
        placeRef.current = cut;
        uncutRef.current = { ...uncut, shift };
        // The text moved back up past every line captured: another file's are shown now.
        if (shift < 0 && !cut.anchors.some(({ offsetTop }) => offsetTop >= wholeFrom(cut))) {
          if (withContent) followContent(node, pane.top, cut);
          captureMounted();
        }
      }
      scrollMemory.set(scrollSlot, node.scrollTop);
      ownWrite(node.scrollTop);
      recaptureOnceSettled();
    },
    [container, scrollSlot, stopLoop, ownWrite, captureMounted, recaptureOnceSettled],
  );

  const dispatch = useCallback(
    (event: PlaceEvent): void => {
      const { state, command } = step(stateRef.current, event, now());
      stateRef.current = state;
      if (command === "capture" && event.kind === "content-resized") {
        if (typeof requestAnimationFrame === "undefined") capture();
        else captureWhenIdle();
      } else if (command === "capture") {
        cancelIdleCapture();
        capture(event.kind !== "settled");
      } else if (command === "align" && placeRef.current && hasContent) {
        const moved = alignContent();
        // An intent always runs the convergence loop. A resize inside a
        // session is aligned right here, in the observer callback (after
        // layout, so its reads are free), and restarts the loop only if
        // that pass actually had to move.
        if (event.kind !== "content-resized" || moved >= 1) {
          runLoop();
        }
      } else if (command === "hold-position") {
        holdPosition(event.kind === "viewport-resized" && event.withContent);
      } else if (command === "centre-focus") {
        centreFocus();
      }
      if (event.kind === "release") {
        stopLoop();
        // A restore it ends is called off with its navigation, which would
        // otherwise time out and land on the file's start, over the landing.
        if (restoreRef.current !== null) {
          restoreRef.current = null;
          cancelNav();
        }
      }
      if (event.kind === "gesture") {
        stopLoop();
        // The reader is driving: a navigation command still running is
        // theirs no longer, and the next `n` starts from where they go.
        restoreRef.current = null;
        cancelNav();
        if (useUi.getState().navCursor !== null) useUi.setState({ navCursor: null });
      }
    },
    [
      capture,
      captureWhenIdle,
      alignContent,
      holdPosition,
      runLoop,
      centreFocus,
      stopLoop,
      hasContent,
    ],
  );
  dispatchRef.current = dispatch;

  // A Back/Forward restore (spec 2026-10-05 §3.7): the saved place becomes
  // the pane's, reshaped so alignment picks exactly the restore anchor, and
  // the restore phase holds it until the anchor sits at its saved offset.
  const restore = useCallback((intent: RestoreIntent): void => {
    restoreRef.current = { intent };
    placeRef.current = restoreContext(intent.place.context, intent.place.anchor);
    uncutRef.current = null;
    dispatchRef.current({ kind: "restore-begin", windowMs: RESTORE_WINDOW_MS });
  }, []);

  // A restore ends with its request: once the store no longer carries it (a
  // newer command, or this one moving on or ending), the pane stops holding
  // the saved place, so a landing that follows is not pulled back to it.
  useEffect(
    () =>
      useUi.subscribe((state) => {
        const restoring = restoreRef.current;
        if (!restoring || state.restoreIntent?.id === restoring.intent.id) return;
        restoreRef.current = null;
        stopLoop();
        dispatchRef.current({ kind: "restore-cancel" });
      }),
    [stopLoop],
  );

  // Review navigation asks the pane for the reader's place, and hands it
  // restores, through this registration: a synchronous capture, from the DOM,
  // at the moment it asks.
  useEffect(
    () =>
      registerPane(memoryKey, {
        capture: () => {
          // The saved place a restore is holding is not the reader's yet.
          if (restoreRef.current) return placeRef.current;
          capture();
          return placeRef.current;
        },
        restore,
      }),
    [memoryKey, capture, restore],
  );

  // Focus: the reader clicked a line.
  useEffect(() => {
    if (!hasContent) return;
    dispatchRef.current({ kind: "focus" });
  }, [focusLine, focusSectionPath, hasContent]);

  // Navigation: a different document clears the place.
  const documentRef = useRef(options.documentKey);
  const drawnDocumentRef = useRef(options.documentKey);
  drawnDocumentRef.current = options.documentKey;
  const placeHere = useCallback(
    () => (documentRef.current === drawnDocumentRef.current ? placeRef.current : null),
    [],
  );
  useLayoutEffect(() => {
    if (documentRef.current === options.documentKey) return;
    documentRef.current = options.documentKey;
    placeRef.current = null;
    uncutRef.current = null;
    restoreRef.current = null;
    stopLoop();
    dispatchRef.current({ kind: "navigate" });
  }, [options.documentKey, stopLoop]);

  // One observer for the pane's size and the content's height, in one order.
  // The pane's content is one child, its document root (DiffPane's
  // `DocumentRoot`), present whether or not there is content yet. It is
  // re-subscribed per document all the same: the pane's error boundary resets
  // on a new document and mounts a new root. The baselines live in refs so a
  // re-subscribe cannot fold a real change into them (see the old `armRef`
  // note in DiffPane's history).
  const widthRef = useRef<number | null>(null);
  const heightRef = useRef<number | null>(null);
  const viewportRef = useRef<number | null>(null);
  useEffect(() => {
    const node = container.current;
    if (!node || typeof ResizeObserver === "undefined") return undefined;
    const observer = new ResizeObserver(() => {
      const nextWidth = node.clientWidth;
      const nextHeight = node.scrollHeight;
      const nextViewport = node.clientHeight;
      const viewport = viewportRef.current;
      viewportRef.current = nextViewport;
      // Before the content, which is then aligned on what this height shows.
      if (viewport !== null && nextViewport !== viewport) {
        // Content shorter than the pane reads as the pane's own height.
        const withContent =
          nextWidth !== widthRef.current ||
          Math.max(heightRef.current ?? 0, nextViewport) !== Math.max(nextHeight, viewport);
        dispatchRef.current({ kind: "viewport-resized", withContent });
        if (!withContent && now() <= stateRef.current.holdUntil) {
          heightRef.current = nextHeight;
          return;
        }
      }
      const width = widthRef.current;
      widthRef.current = nextWidth;
      if (width !== null && nextWidth !== width) {
        heightRef.current = nextHeight;
        // A width change re-wraps every line: a layout intent.
        dispatchRef.current({ kind: "intent", windowMs: LAYOUT_CORRECTION_MS });
        return;
      }
      const height = heightRef.current;
      if (height === nextHeight) return;
      heightRef.current = nextHeight;
      // The first measurement is the pane learning its own size.
      if (height !== null) dispatchRef.current({ kind: "content-resized" });
    });
    observer.observe(node);
    for (const child of node.children) observer.observe(child);
    return () => observer.disconnect();
  }, [container, options.documentKey]);

  // Scroll keys are gestures. The pane is not focusable, so after a click on
  // its text a key press goes to the document body, not to the pane: listen
  // on the document, for the active pane, to keys aimed at it or at the page.
  useEffect(() => {
    if (!active) return undefined;
    const onKey = (event: KeyboardEvent): void => {
      const target = event.target instanceof HTMLElement ? event.target : null;
      if (!isPaneScrollKey(event.key, target)) return;
      const node = container.current;
      const aimedHere =
        target === null ||
        target === document.body ||
        target === document.documentElement ||
        (node !== null && node.contains(target));
      if (aimedHere) signalGesture();
    };
    document.addEventListener("keydown", onKey, true);
    return () => document.removeEventListener("keydown", onKey, true);
  }, [container, active]);

  useEffect(
    () => () => {
      stopLoop();
      clearTimeout(settleRef.current);
      if (idleCaptureRef.current !== null && typeof cancelAnimationFrame !== "undefined") {
        cancelAnimationFrame(idleCaptureRef.current);
      }
    },
    [stopLoop],
  );

  const hold = useCallback(
    (windowMs: number) => dispatchRef.current({ kind: "intent", windowMs }),
    [],
  );
  const extend = useCallback(
    (windowMs: number) => dispatchRef.current({ kind: "extend", windowMs }),
    [],
  );
  const gesture = useCallback(() => signalGesture(), []);
  const release = useCallback(() => dispatchRef.current({ kind: "release" }), []);
  // The rows land in one commit; chunks that re-key remount over the next
  // frame or two (placeholders, then rows as they near the viewport). The
  // pane-layout window covers that. The folder's 4s context window is for
  // sections that fetch, and these rows are already here.
  const rowsChanged = useCallback(
    () => dispatchRef.current({ kind: "rows-changed", windowMs: LAYOUT_CORRECTION_MS }),
    [],
  );
  const holdNearest = useCallback(
    (path: string, hunks: readonly DiffHunk[]): string | null => {
      const place = restoreRef.current ? null : placeHere();
      const nearest = place && nearestLeft(place, path, hunks);
      if (!place || !nearest) return null;
      // Last: a row spliced in around a thread is in no diff's rows, and may still be drawn.
      placeRef.current = { ...place, anchors: [...place.anchors, nearest] };
      // Also when the dock changes the pane's height before the rows are laid out.
      const uncut = uncutRef.current;
      if (uncut) {
        const anchor = { ...nearest, offsetTop: nearest.offsetTop - uncut.shift };
        const anchors = [...uncut.place.anchors, anchor];
        uncutRef.current = { ...uncut, place: { ...uncut.place, anchors } };
      }
      panelAnchors.set(memoryKey, placeRef.current);
      return nearest.key;
    },
    [memoryKey, placeHere],
  );
  // A jump (End, a scrollbar drag) is captured over placeholders, and rows of exactly their height
  // resize nothing. A pane with no place yet has its own ways to its first.
  const rowsMounted = useCallback(() => {
    if (placeRef.current !== null) captureWhenIdle();
  }, [captureWhenIdle]);
  const awaitData = useCallback(() => dispatchRef.current({ kind: "awaiting-data" }), []);
  const dataArrived = useCallback(
    () => dispatchRef.current({ kind: "data-arrived", windowMs: LAYOUT_CORRECTION_MS }),
    [],
  );
  const onScroll = useCallback(
    (scrollTop: number) => {
      scrollMemory.set(scrollSlot, scrollTop);
      const node = container.current;
      const previous = lastTopRef.current;
      lastTopRef.current = scrollTop;
      // A clamp only ever moves the pane up, onto its end: a jump down to the
      // end is the reader's. Only a session asks, so an ordinary scroll frame
      // reads no more geometry.
      const clamped =
        node !== null &&
        inSession() &&
        previous !== null &&
        scrollTop < previous &&
        scrollTop >= node.scrollHeight - node.clientHeight - 1;
      dispatchRef.current({ kind: "scroll", scrollTop, clamped });
    },
    [container, scrollSlot, inSession],
  );
  const begin = useCallback(
    (windowMs: number): PlaceHold => {
      const holdOn = (): void => {
        const scrollTop = stateRef.current.heldTop ?? container.current?.scrollTop ?? 0;
        dispatchRef.current({ kind: "hold", windowMs, scrollTop });
      };
      // The loop would align again before the observer sees the new height. A restore needs it.
      if (restoreRef.current === null) stopLoop();
      // A scroll whose event is still to come is from before this change.
      const top = container.current?.scrollTop ?? null;
      if (top !== null && lastTopRef.current !== null && top !== lastTopRef.current) {
        onScroll(top);
        ownWrite(top);
      }
      const { cancellations } = stateRef.current;
      recaptureRef.current();
      holdOn();
      return {
        extend: () => {
          if (stateRef.current.cancellations === cancellations) holdOn();
        },
      };
    },
    [container, stopLoop, onScroll, ownWrite],
  );
  const shift = useCallback(
    (by: number, makeRoom?: MakeRoom): void => {
      const node = container.current;
      // A restore puts its line by the pane's top, wherever that is now.
      if (!node || restoreRef.current !== null) return;
      const { scrollTop } = node;
      const previous = lastTopRef.current ?? scrollTop;
      // The pane grew where the other shrank, and the browser may have moved it up to its new end.
      const isAtEnd = scrollTop >= node.scrollHeight - node.clientHeight - 1;
      const from = by < 0 && isAtEnd ? Math.max(previous, scrollTop) : scrollTop;
      const { heldTop } = stateRef.current;
      const uncut = uncutRef.current;
      // A jump puts its line where it goes itself.
      const moved =
        uncut === null || currentNav() !== null
          ? 0
          : movedBelow(node, uncut, uncut.top - (heldTop ?? previous) - by);
      if (by === 0 && moved === 0) return;
      // What was made up for already is part of `moved`.
      const top = (heldTop ?? (moved === 0 ? from : previous)) + moved + by;
      makeRoom?.(top - scrollTop);
      dispatchRef.current({ kind: "shifted", windowMs: LAYOUT_CORRECTION_MS, scrollTop: top });
    },
    [container],
  );
  // Stable identity: this object is a context value (DiffPane's
  // ReaderPlaceContext), and a fresh one per render would re-render every
  // consumer (each section's divider) on every DiffPane render.
  return useMemo(
    () => ({
      hold,
      extend,
      begin,
      shift,
      rowsChanged,
      holdNearest,
      rowsMounted,
      gesture,
      release,
      onScroll,
      awaitData,
      dataArrived,
      placeRef,
      placeHere,
      inSession,
      paneWidthRef: widthRef,
    }),
    [
      hold,
      extend,
      begin,
      shift,
      rowsChanged,
      holdNearest,
      rowsMounted,
      gesture,
      release,
      onScroll,
      awaitData,
      dataArrived,
      placeHere,
      inSession,
    ],
  );
};
