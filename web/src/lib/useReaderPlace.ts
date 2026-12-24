// Holds the reader's place in the diff pane. `lib/readerPlace.ts` decides what
// each event means; this hook turns DOM events into those events and carries
// out the commands.
//
// What changes the saved place (`placeRef`), and what doesn't:
// - Replaced: a capture (the reader scrolled or focused a line, idle content settled), a restore,
//   and a dock change right after the pane had to centre its target, whose old offset no longer
//   says where it is.
// - Its lines re-measured: a height change covers the focused line (or thread) after that held the
//   text through a content change, which moved the lines around it. Once, until that happens again.
// - Only the covered line or thread re-measured: a content change was aligned on one of the
//   place's own lines instead. The lines keep their offsets.
// - Untouched: everything else. Above all, while its lines are out of the document, and when only
//   a section's top could be held: they come back, and are then held where they were.

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, type RefObject } from "react";

import type { DiffHunk } from "@purr/api-types";

import { registerPane } from "../navRegistry.ts";
import { ackRequest, cancelNav } from "../navTransaction.ts";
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
} from "./panels.ts";
import {
  INITIAL_PLACE,
  LAYOUT_CORRECTION_MS,
  isPaneScrollKey,
  step,
  type PlaceEvent,
  type PlaceState,
} from "./readerPlace.ts";

/** Consecutive frames needing no meaningful scroll correction before the
 * anchor reconciler considers the geometry settled and stands down. Two rather
 * than one so a single quiet frame in the middle of an avalanche of mounting
 * sections does not end the loop early. */
export const RECONCILE_QUIET_FRAMES = 2;

/** How long a Back/Forward restore may take to hold its anchor in place. */
export const RESTORE_WINDOW_MS = 4000;

/** The saved context reshaped so the alignment's own priorities pick exactly `anchor`. */
const restoreContext = (context: CapturedContext, anchor: RestoreAnchor): CapturedContext => {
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

/** Something of the place still in the document, and where in the pane it was. */
interface AlignTarget {
  readonly el: HTMLElement;
  /** Null when no offset was remembered: it can only be centred. */
  readonly offsetTop: number | null;
  /** `covered` is a line the sticky headers cover whole: it goes back under them. */
  readonly kind: "focus" | "thread" | "line" | "covered" | "section";
}

const threadCard = (
  root: HTMLElement,
  { id, sectionPath }: { readonly id: string; readonly sectionPath: string | null },
): HTMLElement | null => {
  const inSection = sectionPath ? `[data-section-path="${cssEscape(sectionPath)}"] ` : "";
  return root.querySelector<HTMLElement>(`${inSection}[data-thread-id="${cssEscape(id)}"]`);
};

/** What of the place `saved` can be held, best first; looked up only as far as it is asked for. */
function* alignTargets(
  root: HTMLElement,
  saved: CapturedContext,
  focusTarget: string | null,
): Generator<AlignTarget> {
  // 1. Priority: line in focus ONLY IF IT WAS IN VIEW
  if (focusTarget && saved.focusedInView && saved.focusedOffsetTop !== null) {
    // No unscoped fallback. A `"SIDE:line"` key repeats across a folder
    // document, so widening the search to the whole container would find
    // the same line number in a different FILE and scroll there — the very
    // failure this anchor exists to prevent. If the row is not in its own
    // section yet (its chunk has not mounted), the reconciler simply tries
    // again on the next frame.
    const el = queryLineElement(root, focusTarget, saved.focusedSectionPath);
    if (el) yield { el, offsetTop: saved.focusedOffsetTop, kind: "focus" };
  }
  // 2. Priority: the thread card the reader was in (see `ThreadAnchor`).
  // Held at its exact offset, unless the card has shrunk so far (a
  // collapse) that it would sit wholly above the viewport there: then its
  // top goes to the viewport top, so the summary is what the reader sees.
  if (saved.thread) {
    const el = threadCard(root, saved.thread);
    if (el) yield { el, offsetTop: saved.thread.offsetTop, kind: "thread" };
  }
  // 3. Priority: lines that were previously visible in view
  for (const anchor of saved.anchors) {
    const el = queryLineElement(root, anchor.key, anchor.sectionPath);
    if (el) yield { el, offsetTop: anchor.offsetTop, kind: "line" };
  }
  // 4. Priority: visible section in Folder View if no code row matched (e.g. section header/placeholder in view)
  // The next one first, where only its header is on screen: the other's top is far above.
  if (saved.nextSection) {
    const el = root.querySelector<HTMLElement>(
      `[data-section-path="${cssEscape(saved.nextSection.path)}"]`,
    );
    if (el) yield { el, offsetTop: saved.nextSection.offsetTop, kind: "section" };
  }
  if (saved.visibleSectionPath) {
    const el = root.querySelector<HTMLElement>(
      `[data-section-path="${cssEscape(saved.visibleSectionPath)}"]`,
    );
    if (el) yield { el, offsetTop: saved.sectionOffsetTop ?? null, kind: "section" };
  }
  // With no section to hold (a restore of this very row, a file on its own): the row under the
  // headers, exactly where it was.
  if (saved.covered) {
    const { key, sectionPath, offsetTop } = saved.covered;
    const el = queryLineElement(root, key, sectionPath);
    if (el) yield { el, offsetTop, kind: "covered" };
  }
}

/** The target an alignment held, and the offset it was asked to stand at. */
interface HeldTarget {
  readonly el: HTMLElement;
  readonly offsetTop: number;
}

/**
 * Reads offsets as they are once `held` stands where it was asked to: the document's end may keep
 * it from there now, and that is not to become the place.
 */
const offsetsBeside = (
  root: HTMLElement,
  held: HeldTarget,
): { gap: number; of: (el: Element) => number } => {
  const top = root.getBoundingClientRect().top;
  const gap = held.offsetTop - (held.el.getBoundingClientRect().top - top);
  return {
    gap,
    of: (el) => (el === held.el ? held.offsetTop : el.getBoundingClientRect().top - top + gap),
  };
};

/** `saved` with its focused line and thread where they are now; as they were when unmounted. */
const withLiveTargets = (
  root: HTMLElement,
  saved: CapturedContext,
  focusTarget: string | null,
  offsetOf: (el: Element) => number,
): CapturedContext => {
  const { thread } = saved;
  const line =
    focusTarget && saved.focusedInView
      ? queryLineElement(root, focusTarget, saved.focusedSectionPath)
      : null;
  const card = thread ? threadCard(root, thread) : null;
  return {
    ...saved,
    ...(line ? { focusedOffsetTop: offsetOf(line) } : {}),
    ...(thread && card ? { thread: { ...thread, offsetTop: offsetOf(card) } } : {}),
  };
};

/**
 * The place once an alignment held one of its lines and passed over a covered one, which is where
 * the content now has it. `shift` is what the alignment added to `held`.
 */
const placeWithCovered = (
  root: HTMLElement,
  saved: CapturedContext,
  focusTarget: string | null,
  held: HeldTarget,
  shift: number,
): CapturedContext => ({
  ...withLiveTargets(root, saved, focusTarget, offsetsBeside(root, held).of),
  anchors: saved.anchors.map((a) => ({ ...a, offsetTop: a.offsetTop + shift })),
});

/**
 * The place once the pane has shrunk over `held`: `held` keeps its offset, and the lines above it,
 * which a content change will hold instead, are where they are now. They may have moved since they
 * were captured, while `held` was what stayed put. Null while no line shows.
 */
const placeAboveCovered = (
  root: HTMLElement,
  saved: CapturedContext,
  focusTarget: string | null,
  held: HeldTarget,
): CapturedContext | null => {
  const showing = captureContextAnchors(root, null);
  if (showing.anchors.length === 0) return null;
  const { gap, of } = offsetsBeside(root, held);
  return {
    ...withLiveTargets(root, saved, focusTarget, of),
    visibleSectionPath: showing.visibleSectionPath,
    sectionOffsetTop:
      typeof showing.sectionOffsetTop === "number" ? showing.sectionOffsetTop + gap : null,
    nextSection: showing.nextSection && {
      ...showing.nextSection,
      offsetTop: showing.nextSection.offsetTop + gap,
    },
    stickyPx: showing.stickyPx,
    anchors: showing.anchors.map((a) => ({ ...a, offsetTop: a.offsetTop + gap })),
  };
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
  /**
   * Keeps holding, also after a pause longer than the window. Does nothing once
   * the hold is cancelled: the reader scrolled, or the pane went elsewhere.
   */
  extend(): void;
}

export interface ReaderPlace {
  hold: (windowMs: number) => void;
  /** Keep the session open for a change that has not reached layout yet (a drag frame). */
  extend: (windowMs: number) => void;
  /**
   * Before a change that has not reached layout yet: holds the place already
   * captured, reading nothing now (unless the pane last centred its target, which left
   * the captured offset behind). The pane is aligned as the change is laid out.
   */
  begin: (windowMs: number) => PlaceHold;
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
  const placeRef = useRef<CapturedContext | null>(null);
  /**
   * What the last alignment added to the place's own offset, for a sticky header or a collapsed
   * card (see `effectiveAnchorOffsetTop`): the text stands there, so a height change keeps it.
   */
  const placeShiftRef = useRef(0);
  /** The focused line or thread held the text since the place's lines were measured: they may have moved. */
  const linesStaleRef = useRef(false);
  /** The last alignment had to centre its target: the place's offset for it is not where it is. */
  const centredRef = useRef(false);
  /** The Back/Forward restore this pane is carrying out, if any. */
  const restoreRef = useRef<{ intent: RestoreIntent } | null>(null);
  const onGestureRef = useRef(options.onGesture);
  onGestureRef.current = options.onGesture;
  const onRestoredRef = useRef(options.onRestored);
  onRestoredRef.current = options.onRestored;

  const capture = useCallback((): void => {
    const node = container.current;
    if (!node) return;
    const captured = captureContextAnchors(
      node,
      active ? useUi.getState().focusLine : null,
      focusSectionPath,
    );
    placeRef.current = captured;
    placeShiftRef.current = 0;
    linesStaleRef.current = false;
    centredRef.current = false;
    panelAnchors.set(memoryKey, captured);
    stateRef.current = step(stateRef.current, { kind: "captured" }, now()).state;
  }, [container, active, focusSectionPath, memoryKey]);

  const captureRef = useRef(capture);
  captureRef.current = capture;

  // alignTargetInView, moved from DiffPane.tsx, except that it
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
    (saved: CapturedContext, heightAlone = false): boolean => {
      const node = container.current;
      if (!node) return false;
      const focusTarget = (active ? useUi.getState().focusLine : null) ?? saved.focusLine;
      const containerRect = node.getBoundingClientRect();
      const height = containerRect.height;
      const restoring = restoreRef.current !== null;
      // A change of the pane's height alone re-wraps nothing: whichever target the place has goes
      // back to its exact offset, in the pane or not, and nothing is ever centred.
      const exact = heightAlone && !restoring;
      if (exact && height <= 0) return false;

      // The first target still in the document, passing over one whose place is below the pane's
      // end (the dock opened over it): bringing that into view would move the text. With nothing
      // else to hold, it is held where it is.
      let target: AlignTarget | null = null;
      let covered: AlignTarget | null = null;
      for (const candidate of alignTargets(node, saved, focusTarget)) {
        const below = height > 0 && candidate.offsetTop !== null && candidate.offsetTop >= height;
        if (exact ? candidate.offsetTop !== null : restoring || !below) {
          target = candidate;
          break;
        }
        covered ??= candidate;
      }
      const passedOver = target !== null && covered !== null;
      const heldBelow = target === null && covered !== null;
      target ??= covered;

      // Fallback: line in focus even if previously out of view. Scoped to
      // its own file for the same reason as the focused target — an unscoped
      // match here scrolled to a same-numbered line in a different file, which
      // in a folder document is a jump of thousands of pixels.
      if (!target && focusTarget && !exact) {
        const el = queryLineElement(node, focusTarget, saved.focusedSectionPath);
        if (el) target = { el, offsetTop: null, kind: "focus" };
      }
      if (!target) {
        lastAlignDeltaRef.current = 0;
        return false;
      }

      const { el } = target;
      if (target.offsetTop !== null && height > 0) {
        const elRect = el.getBoundingClientRect();
        const { offsetTop, visibleTop } = exact
          ? { offsetTop: target.offsetTop + placeShiftRef.current, visibleTop: containerRect.top }
          : effectiveAnchorOffsetTop(
              node,
              containerRect,
              el,
              elRect.height,
              target.offsetTop,
              target.kind === "covered" ? null : (saved.stickyPx ?? 0),
            );
        // A section's top stands in for lines that are out of the document: the place is theirs.
        const ownLine = target.kind !== "section";
        if (!exact && ownLine) {
          placeShiftRef.current = offsetTop - target.offsetTop;
          // A covered line held for want of any other says nothing about the rest.
          if (!heldBelow) {
            linesStaleRef.current = target.kind === "focus" || target.kind === "thread";
          }
        }
        const delta = elRect.top - containerRect.top - offsetTop;
        // A zero delta writes nothing: no scroll event, no scroll-anchoring pass.
        if (delta !== 0) node.scrollTop += delta;
        // How far this pass had to move things. The reconciler reads it to
        // decide whether the geometry has settled; a residual near zero means
        // the anchor is where it was asked to be and the loop can stop.
        lastAlignDeltaRef.current = delta;
        if (!exact) centredRef.current = false;
        if (!exact && !heldBelow) {
          // (Neither the pane nor the height of what sticks to its top moved with the scroll.)
          const afterRect = el.getBoundingClientRect();
          if (afterRect.bottom <= visibleTop || afterRect.top >= containerRect.bottom) {
            el.scrollIntoView({ block: "center" });
            lastAlignDeltaRef.current = Infinity;
            centredRef.current = ownLine;
          }
        }
        // See the rules at the top of this file.
        const refreshLines = exact && offsetTop >= height && linesStaleRef.current;
        if ((refreshLines || (passedOver && ownLine)) && placeRef.current === saved) {
          const held = { el, offsetTop };
          const place = refreshLines
            ? placeAboveCovered(node, saved, focusTarget, held)
            : placeWithCovered(node, saved, focusTarget, held, placeShiftRef.current);
          if (place !== null) {
            placeRef.current = place;
            panelAnchors.set(memoryKey, place);
            placeShiftRef.current = 0;
            linesStaleRef.current = false;
          }
        }
      } else {
        // No usable geometry (jsdom, a zero-height pane) or no remembered
        // offset: centring is the only meaningful answer, and it is not a
        // measurable correction, so the reconciler must not treat it as
        // convergence evidence either way.
        el.scrollIntoView({ block: "center" });
        lastAlignDeltaRef.current = 0;
      }
      scrollMemory.set(scrollSlot, node.scrollTop);
      // Our own write must not read back as a user scroll on the next scroll
      // event. Without this the handler re-captured the anchor from the
      // POST-correction position, so each pass re-based the target it was
      // converging on and repeated corrections drifted.
      ownWrite(node.scrollTop);
      return true;
    },
    [active, scrollSlot, memoryKey, container, ownWrite],
  );

  const centreFocus = useCallback((): void => {
    const node = container.current;
    const focus = active ? useUi.getState().focusLine : null;
    if (!node || !focus) return;
    const line = queryLineElement(node, focus, focusSectionPath);
    if (!line) return;
    line.scrollIntoView({ block: "center" });
    // Where the line is now is the place the session holds.
    capture();
    ownWrite(node.scrollTop);
  }, [container, active, focusSectionPath, capture, ownWrite]);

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
    const before = node.scrollTop;
    alignTargetInView(placeRef.current);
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
    const moved = Math.abs(node.scrollTop - before);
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
  }, [container, alignTargetInView, stopLoop]);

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

  const dispatch = useCallback(
    (event: PlaceEvent): void => {
      const { state, command } = step(stateRef.current, event, now());
      stateRef.current = state;
      if (command === "capture" && event.kind === "content-resized") {
        if (typeof requestAnimationFrame === "undefined") capture();
        else captureWhenIdle();
      } else if (command === "capture") {
        cancelIdleCapture();
        capture();
      } else if (command === "align" && placeRef.current && hasContent) {
        const node = container.current;
        const before = node?.scrollTop ?? 0;
        const heightAlone = event.kind === "viewport-resized" && restoreRef.current === null;
        alignTargetInView(placeRef.current, heightAlone);
        // A height change is done in that one pass: the loop's own passes are for content still
        // settling. An intent always runs the convergence loop. A resize inside a
        // session is aligned right here, in the observer callback (after
        // layout, so its reads are free), and restarts the loop only if
        // that pass actually had to move.
        const observed = event.kind === "content-resized" || event.kind === "viewport-resized";
        const moved = Math.abs((node?.scrollTop ?? 0) - before) >= 1;
        if (!heightAlone && (!observed || moved)) {
          runLoop();
        }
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
    [capture, captureWhenIdle, alignTargetInView, runLoop, centreFocus, stopLoop, hasContent],
  );
  dispatchRef.current = dispatch;

  // A Back/Forward restore (spec 2026-10-05 §3.7): the saved place becomes
  // the pane's, reshaped so alignment picks exactly the restore anchor, and
  // the restore phase holds it until the anchor sits at its saved offset.
  const restore = useCallback((intent: RestoreIntent): void => {
    restoreRef.current = { intent };
    placeRef.current = restoreContext(intent.place.context, intent.place.anchor);
    placeShiftRef.current = 0;
    linesStaleRef.current = false;
    centredRef.current = false;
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
      const width = widthRef.current;
      widthRef.current = nextWidth;
      if (width !== null && nextWidth !== width) {
        heightRef.current = nextHeight;
        // A width change re-wraps every line: a layout intent.
        dispatchRef.current({ kind: "intent", windowMs: LAYOUT_CORRECTION_MS });
        return;
      }
      const height = heightRef.current;
      if (height === nextHeight) {
        // A pane squeezed to nothing is aligned when it has height again.
        if (viewport !== null && nextViewport !== viewport && nextViewport > 0) {
          dispatchRef.current({ kind: "viewport-resized" });
        }
        return;
      }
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
  const begin = useCallback((windowMs: number): PlaceHold => {
    if (centredRef.current && restoreRef.current === null) captureRef.current();
    dispatchRef.current({ kind: "extend", windowMs });
    const begunAt = stateRef.current.cancellations;
    return {
      extend: () => {
        if (stateRef.current.cancellations !== begunAt) return;
        dispatchRef.current({ kind: "extend", windowMs });
      },
    };
  }, []);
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
  const inSession = useCallback((): boolean => {
    const session = stateRef.current.session;
    return session !== null && now() <= session.until;
  }, []);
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
  // Stable identity: this object is a context value (DiffPane's
  // ReaderPlaceContext), and a fresh one per render would re-render every
  // consumer (each section's divider) on every DiffPane render.
  return useMemo(
    () => ({
      hold,
      extend,
      begin,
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
