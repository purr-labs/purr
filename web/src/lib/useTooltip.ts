import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type RefCallback,
} from "react";

import { pushDismissible } from "./dismissStack.ts";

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
  triggerRect: DOMRect,
  tooltipSize: { width: number; height: number },
): TooltipPosition => {
  const viewportHeight = window.innerHeight;
  const viewportWidth = window.innerWidth;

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
 * True when a leave/blur's `relatedTarget` — where the pointer/focus is
 * actually GOING — still lands inside the trigger or its own (portaled)
 * tooltip: not a real leave, whatever else the event says.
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
 */
const staysWithinTriggerOrTooltip = (
  relatedTarget: EventTarget | null,
  trigger: HTMLElement | null,
  tooltip: HTMLElement | null,
): boolean => {
  if (!(relatedTarget instanceof Node)) return false;
  return Boolean(trigger?.contains(relatedTarget) || tooltip?.contains(relatedTarget));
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
  const { hoverDelayMs = 400 } = options;
  const id = useId();
  const [open, setOpen] = useState(false);
  const [position, setPosition] = useState<TooltipPosition | null>(null);
  const triggerNode = useRef<HTMLElement | null>(null);
  const tooltipNode = useRef<HTMLElement | null>(null);
  const openTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const triggerRef = useCallback<RefCallback<HTMLElement>>((node) => {
    triggerNode.current = node;
  }, []);
  const tooltipRef = useCallback<RefCallback<HTMLElement>>((node) => {
    tooltipNode.current = node;
  }, []);

  const clearOpenTimer = (): void => {
    if (openTimer.current === null) return;
    clearTimeout(openTimer.current);
    openTimer.current = null;
  };

  const openNow = useCallback(() => setOpen(true), []);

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
      staysWithinTriggerOrTooltip(event.relatedTarget, triggerNode.current, tooltipNode.current)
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

  const onBlur = useCallback((event: RelatedTargetEvent) => {
    if (
      staysWithinTriggerOrTooltip(event.relatedTarget, triggerNode.current, tooltipNode.current)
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
   * content counts as "the user clicked the trigger itself".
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
      // "inside the tooltip's own rendered content" is checked here.
      if (staysWithinTriggerOrTooltip(event.target, null, tooltipNode.current)) return;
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
    return pushDismissible(close);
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
    // focus-opened tooltip (WCAG 1.4.13) is exempt: the trigger stays
    // "open" for as long as it's focused regardless of where the mouse
    // happens to be (moving the mouse away from a keyboard-focused trigger
    // must not close its own description).
    const onPointerMove = (event: PointerEvent): void => {
      const trigger = triggerNode.current;
      if (trigger && document.activeElement === trigger) return;
      if (
        pointInsideRect(event.clientX, event.clientY, trigger) ||
        pointInsideRect(event.clientX, event.clientY, tooltipNode.current)
      ) {
        return;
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
  useLayoutEffect(() => {
    if (!open) {
      setPosition(null);
      return;
    }
    const trigger = triggerNode.current;
    const tooltip = tooltipNode.current;
    if (!trigger || !tooltip) return;
    setPosition(placeTooltip(trigger.getBoundingClientRect(), tooltip.getBoundingClientRect()));
  }, [open]);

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
      const trigger = triggerNode.current;
      const node = tooltipNode.current;
      if (!trigger || !node) return;
      setPosition(placeTooltip(trigger.getBoundingClientRect(), node.getBoundingClientRect()));
    });
    observer.observe(tooltip);
    return () => observer.disconnect();
  }, [open]);

  return {
    open,
    id,
    position,
    triggerRef,
    tooltipRef,
    close,
    triggerProps: {
      tabIndex: 0,
      "aria-describedby": open ? id : undefined,
      onMouseEnter,
      onMouseLeave,
      onFocus: openNow,
      onBlur,
      onPointerDown,
    },
  };
};
