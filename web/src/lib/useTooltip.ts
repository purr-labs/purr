import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type RefCallback,
  type RefObject,
} from "react";

import { pushDismissible } from "./dismissStack.ts";
import { SURFACE_SELECTOR } from "../ui/surface.ts";

/** Kept between a tooltip and the viewport edge when clamping it
 * horizontally, and how far above/below the trigger it's willing to sit
 * flush without margin (see `placeTooltip` below). */
const VIEWPORT_MARGIN = 8;

export interface TooltipPosition {
  top: number;
  left: number;
  /** True when there wasn't room below the trigger, so the tooltip sits
   * above it instead — callers add a class so the hover-bridging padding
   * swaps to the trigger-facing edge. */
  above: boolean;
  side?: "right" | "left";
}

/**
 * Fixed-position placement for a tooltip, anchored off its trigger's own
 * `getBoundingClientRect()` — the same convention as the mention
 * autocomplete popup and the user hovercard (`MentionAutocomplete.tsx`,
 * `Hovercard.tsx`). A tooltip's content (and thus height) can vary a lot —
 * a one-line hint vs. a churn breakdown with a scrolling file list — so this
 * also takes the tooltip's own measured size and flips it above the trigger
 * when there isn't room below, and clamps left/right into the viewport with
 * a margin. Escaping `position: fixed` (rather than `position: absolute`,
 * relative to the trigger) is the point: an absolutely-positioned tooltip
 * gets clipped by any scrolling ancestor's `overflow: hidden` — exactly what
 * the sidebar's file-pane/commit-rail panes do to a tooltip near their edge.
 */
export const placeTooltip = (
  triggerRect: DOMRect | { top: number; left: number; right: number; bottom: number },
  tooltipSize: { width: number; height: number },
  viewport: { width: number; height: number } = {
    width: typeof window !== "undefined" ? window.innerWidth : 1024,
    height: typeof window !== "undefined" ? window.innerHeight : 768,
  },
): TooltipPosition => {
  const viewportHeight = viewport.height;
  const viewportWidth = viewport.width;

  const fitsBelow = triggerRect.bottom + tooltipSize.height <= viewportHeight;
  const above = !fitsBelow;
  // Flush against the trigger's far edge either way (no gap) — the visual
  // gap is the tooltip's own padding. For a popover rendered as an actual
  // DOM CHILD of its trigger (the churn widgets, ChurnWidget.tsx) that
  // padding keeps the popover part of the trigger's own hoverable box, so
  // the pointer's path from the trigger down into it never crosses a dead
  // zone that would fire `mouseleave` before arriving — the pointer can
  // move into the popover itself (to scroll a long generated-files list)
  // without closing it. That is NOT true of a popover rendered through a
  // portal (the `Tooltip` primitive, `components/Tooltip.tsx`): a portaled
  // node lives outside the trigger's own DOM subtree entirely, so hovering
  // into it always counts as having left the trigger, however flush the
  // padding makes it look — a portaled tooltip only stays open while the
  // pointer is still over the TRIGGER itself.
  const top = above ? triggerRect.top - tooltipSize.height : triggerRect.bottom;

  const maxLeft = Math.max(viewportWidth - tooltipSize.width - VIEWPORT_MARGIN, VIEWPORT_MARGIN);
  const left = Math.min(Math.max(triggerRect.left, VIEWPORT_MARGIN), maxLeft);

  return { top, left, above };
};

/**
 * Fixed-position placement for a tooltip that sits BESIDE an anchor node (e.g.
 * a dropdown menu popup) aligned with a trigger row inside it.
 * Tries the right side first; if there isn't room, flips to the left side;
 * if neither fits, falls back to standard `placeTooltip` (below/above).
 */
export const placeTooltipBeside = (
  triggerRect: { top: number; left: number; right: number; bottom: number },
  tooltipSize: { width: number; height: number },
  anchorRect: { top: number; left: number; right: number; bottom: number },
  viewport: { width: number; height: number } = {
    width: typeof window !== "undefined" ? window.innerWidth : 1024,
    height: typeof window !== "undefined" ? window.innerHeight : 768,
  },
): TooltipPosition => {
  const margin = VIEWPORT_MARGIN;
  const gap = 6;
  const rightLeft = anchorRect.right + gap;
  const rightFits = rightLeft + tooltipSize.width + margin <= viewport.width;

  if (rightFits) {
    const maxTop = Math.max(margin, viewport.height - tooltipSize.height - margin);
    const top = Math.min(Math.max(triggerRect.top, margin), maxTop);
    return { top, left: rightLeft, above: false, side: "right" };
  }

  const leftLeft = anchorRect.left - tooltipSize.width - gap;
  const leftFits = leftLeft >= margin;

  if (leftFits) {
    const maxTop = Math.max(margin, viewport.height - tooltipSize.height - margin);
    const top = Math.min(Math.max(triggerRect.top, margin), maxTop);
    return { top, left: leftLeft, above: false, side: "left" };
  }

  return placeTooltip(triggerRect, tooltipSize, viewport);
};

/**
 * True when a leave/blur/pointerdown target — where the pointer/focus IS, or
 * is GOING to — still lands inside the trigger, its own tooltip, or one of
 * the tooltip's registered PORTAL subtrees: not a real leave (or an outside
 * click), whatever else the event says.
 *
 * This is deliberately NOT `components/Tooltip.tsx`'s `isNestedTriggerEvent`,
 * and that distinction is the fix for #13 ("the tooltip doesn't go away when
 * moving the mouse right and down… I saw this on Safari"): React's synthetic
 * `mouseleave`/`blur` sets `event.target` to the INNERMOST node the
 * pointer/focus was actually on, not `event.currentTarget` (the trigger
 * whose handler is running). Leaving a trigger THROUGH one of its own nested
 * triggers — a PR tab's `×` button, itself its own tooltip trigger, sitting
 * at the tab's right edge — makes that `target` the nested trigger's DOM
 * node. `isNestedTriggerEvent` reads that as "a nested trigger's own leave,
 * not mine" and swallows it — correct for ENTER/FOCUS (a deeper trigger
 * opening must not also open this one), but wrong for LEAVE/BLUR: the outer
 * trigger really was left, and swallowing that event means its tooltip never
 * closes. `relatedTarget` sidesteps the whole question of how deep the DOM
 * the pointer happened to be a moment ago — it names where the pointer/focus
 * is headed, which is exactly what "did this actually leave" needs.
 *
 * `portals` (adversarial review, C1/C2): a non-portaled popover
 * (`ReviewStatusPill`/`AssigneeStrip`) can still have a PORTALED descendant
 * of its own (`PersonPicker`'s candidate list, escaping the popover's own
 * `overflow: auto` row list — see that file's doc) — a node that is NOT a
 * DOM descendant of `tooltip`, even though it renders as part of the exact
 * same interactive widget. React still bubbles the SYNTHETIC event through
 * the REACT tree from a portaled child up to this trigger's handler (that's
 * how a click on a portaled candidate reaches `onPointerDown` at all), but
 * `tooltip.contains(target)` is false for it — `target` lives in
 * `document.body`, not inside `tooltip`'s DOM subtree. Without checking the
 * registered portal roots too, that click read as "outside the tooltip",
 * closing (and unmounting) the popover before its own `pick()` ever ran.
 */
const staysWithinTriggerOrTooltip = (
  eventTarget: EventTarget | null,
  trigger: HTMLElement | null,
  tooltip: HTMLElement | null,
  portals?: ReadonlySet<HTMLElement>,
): boolean => {
  if (!(eventTarget instanceof Node)) return false;
  if (trigger?.contains(eventTarget) || tooltip?.contains(eventTarget)) return true;
  if (!portals) return false;
  for (const portal of portals) {
    if (portal.contains(eventTarget)) return true;
  }
  return false;
};

/**
 * True when the point `(clientX, clientY)` falls inside `node`'s current
 * `getBoundingClientRect()`. Used by the open-gated `pointermove` safety net
 * below, which asks this on every move rather than trusting a leave event to
 * fire at all — the Safari-robust half of the #13 fix, independent of
 * `staysWithinTriggerOrTooltip`'s (Chrome/Firefox-reliable, but
 * event-dependent) `relatedTarget` check.
 */
const pointInsideRect = (clientX: number, clientY: number, node: HTMLElement | null): boolean => {
  if (!node) return false;
  const rect = node.getBoundingClientRect();
  return (
    clientX >= rect.left && clientX <= rect.right && clientY >= rect.top && clientY <= rect.bottom
  );
};

export interface UseTooltipOptions {
  /**
   * Delay (ms) before a hover opens the tooltip — long enough that a
   * pointer merely passing over the trigger doesn't pop one up, the same
   * intent-delay convention as a native browser `title`. Focus always opens
   * immediately (no delay), since a keyboard user tabbing onto the trigger
   * has already committed to it. Defaults to 400ms; pass 0 for the churn
   * widgets' instant-open behavior, where the hover itself IS the point of
   * the interaction rather than an aside.
   */
  hoverDelayMs?: number;
  /**
   * While true, this tooltip cannot OPEN — for a caller that owns a gesture the
   * tooltip would talk over (the PR tab strip's drag-to-reorder; see
   * `components/Tooltip.tsx`'s own `suppressed` prop). An already-open one is
   * closed, and a pending hover-intent timer cancelled, the moment it goes true.
   *
   * Gating `setOpen(true)` rather than closing after the fact, and that is the
   * whole design: a close-after-open version still ENTERED the open state, so
   * `open` transitioned true then false and every consumer of that transition
   * ran for a card the user never saw. `Tooltip`'s `onOpenChange` is one such
   * consumer, and the PR strip's warm-hover window (`PrTabs.tsx`'s
   * `useWarmHoverDelay`) counts it: hesitating over a tab mid-drag heated the
   * window, so the first hover AFTER the drop popped a 360px card open in 30ms
   * instead of the intended 400. Never entering the state means there is no
   * transition to consume.
   */
  suppressed?: boolean;
  /** Whether the tooltip renders below/above the trigger (default "below")
   * or beside an anchor element ("beside"). */
  placement?: "below" | "beside";
  /** An optional external anchor element ref to position beside when
   * `placement === "beside"`. Defaults to the trigger element itself. */
  besideOf?: RefObject<HTMLElement | null>;
}

/** The minimal shape this cares about from a leave/blur event — a
 * `MouseEvent`'s or `FocusEvent`'s `relatedTarget` names where the
 * pointer/focus is actually GOING, which is what decides whether this is a
 * real leave at all (see `staysWithinTriggerOrTooltip`, below). Kept
 * structural (not `React.MouseEvent`/`FocusEvent`) so callers that spread
 * `triggerProps` straight onto a native element and callers that pass a
 * `SyntheticEvent`-typed wrapper (`components/Tooltip.tsx`) both satisfy it
 * without a cast. */
interface RelatedTargetEvent {
  relatedTarget: EventTarget | null;
}

export interface UseTooltipResult {
  open: boolean;
  id: string;
  position: TooltipPosition | null;
  triggerRef: RefCallback<HTMLElement>;
  tooltipRef: RefCallback<HTMLElement>;
  /** Closes the tooltip immediately (cancelling any pending hover-intent
   * timer) — exposed directly, not just via the trigger handlers below, so
   * a NESTED tooltip can close its ancestors when it opens (see
   * `lib/tooltipNesting.ts`'s `useTooltipNesting`). */
  close: () => void;
  /** Registers a PORTALED descendant's root node (e.g. `PersonPicker`'s
   * candidate list, portaled to `document.body`) as part of this tooltip's
   * own widget for dismissal purposes — see `staysWithinTriggerOrTooltip`'s
   * doc. Returns an unregister function; call it when the portaled node
   * unmounts (or changes), same contract as `pushDismissible`. A no-op cost
   * for every caller with no portaled descendant — the vast majority. */
  registerPortal: (node: HTMLElement) => () => void;
  triggerProps: {
    tabIndex: 0;
    "aria-describedby": string | undefined;
    onMouseEnter: () => void;
    onMouseLeave: (event: RelatedTargetEvent) => void;
    onFocus: () => void;
    onBlur: (event: RelatedTargetEvent) => void;
    /** See `onPointerDown` below: a POINTER activation of the TRIGGER itself
     * (not a click bubbling up from inside the popover's own content)
     * dismisses the tip. */
    onPointerDown: (event: { pointerType?: string; target: EventTarget | null }) => void;
  };
}

/**
 * Shared open/dismiss/position behavior for every tooltip in the app —
 * originally the churn widgets' own `useChurnTooltip` (header, file, folder,
 * commit), now generalized so the lightweight `Tooltip` primitive
 * (`components/Tooltip.tsx`) consumes the exact same mechanics rather than a
 * second, drifting implementation: hover-intent delay (or instant, per
 * `hoverDelayMs`) and focus open the tooltip; per WCAG 1.4.13 (content on
 * hover or focus must be dismissible), Escape closes it without moving the
 * pointer away. Each caller gets its own `id` (via `useId`), so many
 * triggers can render on screen at once without colliding on
 * `aria-describedby`/tooltip ids.
 *
 * Also computes the tooltip's `position` (see `placeTooltip`): callers wire
 * `triggerRef`/`tooltipRef` onto the trigger element and the rendered
 * tooltip respectively, and render the tooltip with `position: fixed` at the
 * returned coordinates. A fixed-position tooltip doesn't scroll along with
 * its row, so it also closes on any scroll outside itself — a capture-phase
 * window listener, same pattern as the mention autocomplete popup
 * (`MentionAutocomplete.tsx`) — and on any viewport resize, rather than
 * trying to track the trigger's new position. While open, a
 * `ResizeObserver` on the tooltip node keeps `position` in sync with the
 * tooltip's own size, not just its trigger's — necessary because the
 * tooltip's content can change size without a re-open (e.g. a session
 * refresh landing mid-hover), which would otherwise leave a stale placement
 * (a flipped-above tooltip growing downward into its trigger).
 *
 * Zero document/window listeners are registered while closed — every effect
 * below is gated on `open` and tears its own listener down when it flips
 * false, so an idle page with many tooltip triggers costs nothing until one
 * actually opens.
 */
export const useTooltip = (options: UseTooltipOptions = {}): UseTooltipResult => {
  const { hoverDelayMs = 400, suppressed = false, placement = "below", besideOf } = options;
  const id = useId();
  const [open, setOpen] = useState(false);
  const [position, setPosition] = useState<TooltipPosition | null>(null);
  const triggerNode = useRef<HTMLElement | null>(null);
  const tooltipNode = useRef<HTMLElement | null>(null);
  const openTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  // Every registered portaled descendant's root — see `registerPortal`'s
  // and `staysWithinTriggerOrTooltip`'s docs. A plain mutable `Set` (not
  // state): membership changes on every mount/unmount of a portaled node,
  // and none of that needs to trigger a re-render of ITS OWN — only the
  // dismissal checks that read it, on the next real event, care.
  const portalNodes = useRef<Set<HTMLElement>>(new Set());

  const triggerRef = useCallback<RefCallback<HTMLElement>>((node) => {
    triggerNode.current = node;
  }, []);
  const tooltipRef = useCallback<RefCallback<HTMLElement>>((node) => {
    tooltipNode.current = node;
  }, []);
  const registerPortal = useCallback((node: HTMLElement): (() => void) => {
    portalNodes.current.add(node);
    return () => {
      portalNodes.current.delete(node);
    };
  }, []);

  const clearOpenTimer = (): void => {
    if (openTimer.current === null) return;
    clearTimeout(openTimer.current);
    openTimer.current = null;
  };

  // Read through a ref by `openNow`, not closed over: the hover-intent timer
  // fires up to `hoverDelayMs` after the mouse entered, by which time a drag may
  // have started, and it has to see the CURRENT answer.
  const suppressedRef = useRef(suppressed);
  suppressedRef.current = suppressed;

  /** The one writer of `open: true`, and the one place suppression is
   * enforced — every path in (hover intent, focus) goes through here. */
  const openNow = useCallback(() => {
    if (suppressedRef.current) return;
    setOpen(true);
  }, []);

  // Set right before `closeAndRefocusTrigger` (below) programmatically
  // refocuses the trigger after an Escape close: `.focus()` fires this
  // trigger's OWN native `focus` synchronously, in the SAME call stack —
  // React's `onFocus` prop is `openNow`, so without this guard the popover
  // reopened itself in the very same batch that had just closed it,
  // undoing the close entirely (a real regression caught by this file's
  // own two-stage-Escape test). Cleared by `onFocus` itself the moment it
  // actually consumes one suppressed focus; a `queueMicrotask` safety net
  // also clears it shortly after in case `.focus()` was a no-op (the
  // trigger isn't focusable at all, e.g. a churn widget's plain hover-only
  // span) and `onFocus` never fires to clear it — nothing here waits on
  // that microtask before the DOM already reflects the close.
  const suppressReopenOnFocus = useRef(false);
  const onFocus = useCallback(() => {
    if (suppressReopenOnFocus.current) {
      suppressReopenOnFocus.current = false;
      return;
    }
    openNow();
  }, [openNow]);

  const onMouseEnter = useCallback(() => {
    clearOpenTimer();
    if (hoverDelayMs <= 0) {
      openNow();
      return;
    }
    openTimer.current = setTimeout(openNow, hoverDelayMs);
  }, [hoverDelayMs, openNow]);

  const onMouseLeave = useCallback((event: RelatedTargetEvent) => {
    if (
      staysWithinTriggerOrTooltip(
        event.relatedTarget,
        triggerNode.current,
        tooltipNode.current,
        portalNodes.current,
      )
    ) {
      return;
    }
    clearOpenTimer();
    setOpen(false);
  }, []);

  const close = useCallback(() => {
    clearOpenTimer();
    setOpen(false);
  }, []);

  /**
   * The other half of `suppressed`: a tooltip that was ALREADY open when
   * suppression started closes, and a pending hover-intent timer is cancelled.
   * Both via `close`, which is idempotent — calling it while already closed
   * reports no transition, so this cannot manufacture an `onOpenChange`.
   *
   * A LAYOUT effect so the close lands before the browser paints, rather than
   * flashing the card for a frame at exactly the moment the user starts
   * dragging under it. (That choice is an acknowledged mutation survivor: jsdom
   * never paints, so swapping it for `useEffect` leaves every test green.)
   * Deliberately NOT keyed on `open` as well: `openNow` is gated now, so open
   * can no longer become true while suppressed, and there is no second
   * direction left for this to catch.
   */
  useLayoutEffect(() => {
    if (suppressed) close();
  }, [suppressed, close]);

  const onBlur = useCallback((event: RelatedTargetEvent) => {
    if (
      staysWithinTriggerOrTooltip(
        event.relatedTarget,
        triggerNode.current,
        tooltipNode.current,
        portalNodes.current,
      )
    ) {
      return;
    }
    clearOpenTimer();
    setOpen(false);
  }, []);

  /**
   * A mouse/touch activation of the trigger dismisses its tooltip: the user has
   * read the tip and acted on it, and a tip that outlives the click goes on to
   * eat the next Escape (the shared dismiss stack peels the topmost layer, and
   * that is the tooltip) — which is how "Escape didn't close the inbox after I
   * clicked Jump to diff" happened. It also often goes stale on the spot: half
   * these triggers are toggles whose tip describes the state that just changed.
   *
   * Pointer only. Keyboard activation (Enter/Space) fires `click` too, but the
   * trigger keeps FOCUS afterwards, and a focused trigger is required to show
   * its description (WCAG 1.4.13) — so that path deliberately leaves it open.
   *
   * Native `pointerdown` BUBBLES too, same caveat as `onBlur` above: for the
   * non-portaled popovers, a pointerdown on an interactive child INSIDE the
   * rendered tooltip content (the typeahead input, a row's button, a checks
   * link) bubbles all the way up to this handler on the trigger — dismissing
   * the tooltip (and, mid-click, UNMOUNTING that child) before its own click
   * ever landed. Only a pointerdown whose target is outside the tooltip's own
   * content (and outside any registered portal — see `staysWithinTriggerOr-
   * -Tooltip`'s doc) counts as "the user clicked the trigger itself".
   *
   * Behavior change, noted rather than silently shipped: `ChecksIndicator`'s
   * popover renders clickable `target=_blank` links (see its own doc on why
   * it isn't the portaled `<Tooltip>` primitive). Before this fix, clicking
   * one of those links ALSO tripped this same bug — the popover closed
   * out from under the click — which happened to look harmless only because
   * the link still navigated (in a new tab) regardless of whether its own
   * container survived the same synchronous dispatch. Now the popover
   * correctly stays open through that click, same as every other one of its
   * interactive children; the link still navigates exactly as before.
   */
  const onPointerDown = useCallback(
    (event: { pointerType?: string; target: EventTarget | null }) => {
      // A synthesised click (`element.click()`, some assistive tech) reports an
      // empty `pointerType`; treat only a real pointer as one.
      if (event.pointerType === "") return;
      // Reuses `staysWithinTriggerOrTooltip` with `trigger` omitted (`null`)
      // rather than a second helper: unlike `onBlur`/`onMouseLeave` (where
      // landing anywhere in EITHER the trigger or the tooltip means "still
      // within the widget"), a pointerdown on the TRIGGER's own chrome must
      // still dismiss — that's the whole point of this handler — so only
      // "inside the tooltip's own rendered content (or a registered portal)"
      // is checked here.
      if (
        staysWithinTriggerOrTooltip(event.target, null, tooltipNode.current, portalNodes.current)
      ) {
        return;
      }
      close();
    },
    [close],
  );

  // A pending hover-intent timer must never fire past unmount (a trigger
  // removed mid-hover).
  useEffect(() => () => clearOpenTimer(), []);

  useEffect(() => {
    if (!open) return undefined;
    // Registers with the shared dismiss stack (`lib/dismissStack.ts`)
    // rather than each tooltip owning its own independent capture listener:
    // N independent `document` capture listeners for Escape all fire on a
    // single keypress regardless of any one of them calling
    // `stopPropagation` (that only stops propagation to OTHER nodes/phases,
    // not sibling listeners already on this same node/phase) — so with a
    // tooltip open over an open hovercard, one Escape used to close BOTH at
    // once instead of peeling off the topmost only.
    //
    // Refocuses the TRIGGER after closing — scoped to this ONE dismissal
    // path deliberately, not folded into `close()` itself: `close()` is
    // also what a nested tooltip calls on its ancestors
    // (`lib/tooltipNesting.ts`) and what `onMouseLeave`/`onPointerMove`
    // call on a plain hover-away, and refocusing the ancestor trigger in
    // either of THOSE cases would steal focus from wherever the user
    // actually is.
    //
    // ONLY when focus was already somewhere INSIDE this widget (adversarial
    // review, R1) — an interactive popover's own input/button, the trigger
    // itself, or a registered portal — at the moment Escape was pressed:
    // unconditionally refocusing regressed a HOVER-opened tooltip (no click
    // or focus at all) sitting under a resting pointer while focus was
    // legitimately elsewhere entirely (typing in an unrelated textarea) —
    // that hover-opened tip becomes the topmost dismissible, and Escape
    // yanked focus off the textarea and onto the chip. When focus truly was
    // inside (the common Escape-while-operating-the-popover case), letting
    // it fall through to `document.body` instead — the browser's default
    // once the focused node unmounts — would drop the user back at the top
    // of the tab order rather than where they started, which is what this
    // still fixes. `.focus()` on a non-focusable trigger (no `tabIndex`,
    // e.g. a churn widget's plain hover-only span) is a no-op, so this
    // branch is safe unconditionally once reached.
    const closeAndRefocusTrigger = (): void => {
      const focusWasInsideWidget = staysWithinTriggerOrTooltip(
        document.activeElement,
        triggerNode.current,
        tooltipNode.current,
        portalNodes.current,
      );
      close();
      if (!focusWasInsideWidget) return;
      suppressReopenOnFocus.current = true;
      triggerNode.current?.focus();
      queueMicrotask(() => {
        suppressReopenOnFocus.current = false;
      });
    };
    return pushDismissible(closeAndRefocusTrigger);
  }, [open, close]);

  useEffect(() => {
    if (!open) return undefined;
    // A fixed-position tooltip doesn't track its trigger's pane scrolling
    // out from under it — dismissing is simpler and just as correct as
    // repositioning (the trigger is still right where it was; hovering it
    // again reopens the tooltip in the right spot). Capture so a scroll on
    // any nested scrollable ancestor is caught, not just window-level
    // scrolling. Scrolling INSIDE the tooltip itself (a long content list
    // may be its own `overflow-y: auto`) must not count — that's the whole
    // point of a scrollable list — so a scroll whose target lives inside the
    // tooltip node is ignored rather than treated as "the trigger's pane
    // moved".
    const onScroll = (event: Event): void => {
      if (
        tooltipNode.current &&
        event.target instanceof Node &&
        tooltipNode.current.contains(event.target)
      ) {
        return;
      }
      setOpen(false);
    };
    window.addEventListener("scroll", onScroll, true);
    return () => window.removeEventListener("scroll", onScroll, true);
  }, [open]);

  useEffect(() => {
    if (!open) return undefined;
    // A fixed-position tooltip is anchored to a snapshot of the trigger's
    // rect, taken while open — a viewport resize invalidates that snapshot
    // (the trigger itself may have moved or reflowed), so dismissing is
    // simpler and just as correct as re-measuring, same tradeoff as the
    // scroll-dismiss above.
    const onResize = (): void => setOpen(false);
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, [open]);

  useEffect(() => {
    if (!open) return undefined;
    // The Safari-robust half of the #13 fix: `onMouseLeave`/`onBlur` above
    // are correct once they fire, but a leave/blur event not firing at all —
    // observed on Safari, not reproduced on demand — leaves nothing to
    // decide anything. This doesn't wait for an event; on every pointer
    // move while open, it just asks where the pointer IS right now. A
    // focus-opened trigger (WCAG 1.4.13) is exempt: it stays "open" for as
    // long as IT is focused regardless of where the mouse happens to be
    // (moving the mouse away from a keyboard-focused trigger must not close
    // its own description) — but that exemption is keyed on the TRIGGER
    // specifically, and (C2, adversarial review) is GONE the moment focus
    // moves into a popover's own interactive child (a `PersonPicker` input):
    // `document.activeElement` is the input then, not the trigger, so
    // moving the mouse onto a registered PORTAL (that input's own candidate
    // list, elsewhere in the DOM) must also be checked geometrically here,
    // same as the trigger/tooltip rects below — the portal is part of the
    // same widget, it just isn't a DOM descendant of `tooltip`.
    const onPointerMove = (event: PointerEvent): void => {
      const trigger = triggerNode.current;
      if (trigger && document.activeElement === trigger) return;
      if (
        pointInsideRect(event.clientX, event.clientY, trigger) ||
        pointInsideRect(event.clientX, event.clientY, tooltipNode.current)
      ) {
        return;
      }
      for (const portal of portalNodes.current) {
        if (pointInsideRect(event.clientX, event.clientY, portal)) return;
      }
      setOpen(false);
    };
    document.addEventListener("pointermove", onPointerMove);
    return () => document.removeEventListener("pointermove", onPointerMove);
  }, [open]);

  useEffect(() => {
    if (!open) return undefined;
    // A pointer that never gets a chance to leave normally — the OS/browser
    // reclaims it mid-hover (a touch scroll takeover, a system gesture) —
    // fires `pointercancel`, not `pointerleave`/`mouseleave`; treat it the
    // same as a real leave rather than leaving the tooltip stuck open.
    const onPointerCancel = (): void => setOpen(false);
    document.addEventListener("pointercancel", onPointerCancel);
    return () => document.removeEventListener("pointercancel", onPointerCancel);
  }, [open]);

  // Measures the trigger + the tooltip's own rendered size once both are
  // mounted, in a layout effect so the placement lands before the browser
  // paints (no visible jump from a wrong first guess to the right spot).
  const computePosition = useCallback((): TooltipPosition | null => {
    const trigger = triggerNode.current;
    const tooltip = tooltipNode.current;
    if (!trigger || !tooltip) return null;

    const triggerRect = trigger.getBoundingClientRect();
    const tooltipRect = tooltip.getBoundingClientRect();

    if (placement === "beside") {
      const anchorNode = besideOf?.current ?? trigger.closest(SURFACE_SELECTOR) ?? trigger;
      const anchorRect = anchorNode ? anchorNode.getBoundingClientRect() : triggerRect;
      return placeTooltipBeside(
        triggerRect,
        { width: tooltipRect.width, height: tooltipRect.height },
        anchorRect,
      );
    }

    return placeTooltip(triggerRect, { width: tooltipRect.width, height: tooltipRect.height });
  }, [placement, besideOf]);

  useLayoutEffect(() => {
    if (!open) {
      setPosition(null);
      return;
    }
    const next = computePosition();
    if (next) setPosition(next);
  }, [open, computePosition]);

  useEffect(() => {
    if (!open) return undefined;
    // The tooltip's own content can change size while it's open — a
    // just-landed session refresh can add/remove rows mid hover — which the
    // one-shot measurement above (keyed only on `open`) never sees, leaving
    // `top`/`left` stale: for a tooltip flipped above its trigger, a stale
    // `top` means it grows DOWNWARD into the trigger instead of staying
    // anchored to its bottom edge. A ResizeObserver on the tooltip node
    // re-measures on every size change, not just on open. jsdom has no
    // ResizeObserver (guarded below; tests stub it directly).
    if (typeof ResizeObserver === "undefined") return undefined;
    const tooltip = tooltipNode.current;
    if (!tooltip) return undefined;
    const observer = new ResizeObserver(() => {
      const next = computePosition();
      if (next) setPosition(next);
    });
    observer.observe(tooltip);
    return () => observer.disconnect();
  }, [open, computePosition]);

  return {
    open,
    id,
    position,
    triggerRef,
    tooltipRef,
    close,
    registerPortal,
    triggerProps: {
      tabIndex: 0,
      "aria-describedby": open ? id : undefined,
      onMouseEnter,
      onMouseLeave,
      onFocus,
      onBlur,
      onPointerDown,
    },
  };
};
