import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type Dispatch,
  type RefCallback,
  type RefObject,
  type SetStateAction,
} from "react";

import { pushDismissible } from "./dismissStack.ts";
import { useDockCovered } from "./dockCovered.ts";
import { SURFACE_SELECTOR } from "../ui/surface.ts";

/** Kept between a tooltip and the viewport edge when clamping it
 * horizontally, and how far above/below the trigger it's willing to sit
 * flush without margin (see `placeTooltip` below). */
export const VIEWPORT_MARGIN = 8;

export interface PlaceTooltipOptions {
  /** Vertical gap (px) between trigger and popup. Defaults to 0 (flush, for CSS-padded hover bridges). */
  gap?: number;
  /** When true, enforces `VIEWPORT_MARGIN` vertically as well: flips to the roomier side and clamps `top` inside the viewport. */
  clampVertical?: boolean;
}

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
 * Fixed-position placement for a tooltip or hovercard, anchored off its trigger's
 * own `getBoundingClientRect()`. Measures the popup's size, flips above the
 * trigger when there isn't room below, and clamps into the viewport with a margin.
 * Escaping `position: fixed` (rather than `position: absolute`, relative to the
 * trigger) avoids clipping by any scrolling ancestor's `overflow: hidden`.
 */
export const placeTooltip = (
  triggerRect: DOMRect | { top: number; left: number; right: number; bottom: number },
  tooltipSize: { width: number; height: number },
  viewport: { width: number; height: number } = {
    width: typeof window !== "undefined" ? window.innerWidth : 1024,
    height: typeof window !== "undefined" ? window.innerHeight : 768,
  },
  options: PlaceTooltipOptions = {},
): TooltipPosition => {
  const { gap = 0, clampVertical = false } = options;
  const viewportHeight = viewport.height;
  const viewportWidth = viewport.width;

  const verticalMargin = clampVertical ? VIEWPORT_MARGIN : 0;
  const belowTop = triggerRect.bottom + gap;
  const aboveTop = triggerRect.top - tooltipSize.height - gap;
  const fitsBelow = belowTop + tooltipSize.height + verticalMargin <= viewportHeight;
  const fitsAbove = aboveTop >= verticalMargin;
  const above = clampVertical
    ? !fitsBelow && (fitsAbove || triggerRect.top > viewportHeight - triggerRect.bottom)
    : !fitsBelow;

  // Flush against the trigger's far edge by default (`gap = 0`) — for a popover
  // rendered as a DOM child of its trigger (`ChurnWidget.tsx`), its CSS padding
  // bridges the hover box. Portaled hovercards pass `{ gap, clampVertical: true }`.
  const rawTop = above ? aboveTop : belowTop;
  const top = clampVertical
    ? Math.min(
        Math.max(rawTop, VIEWPORT_MARGIN),
        Math.max(VIEWPORT_MARGIN, viewportHeight - tooltipSize.height - VIEWPORT_MARGIN),
      )
    : rawTop;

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
let nextTooltipId = 0;

export class TooltipController {
  triggerNode: HTMLElement | null = null;
  tooltipNode: HTMLElement | null = null;
  openTimer: ReturnType<typeof setTimeout> | null = null;
  portalNodes: Set<HTMLElement> | null = null;
  hoverDelayMs: number;
  suppressed: boolean;
  placement: "below" | "beside";
  besideOf: RefObject<HTMLElement | null> | undefined;
  suppressReopenOnFocus = false;
  private cachedId: string | null = null;
  private cachedClose: (() => void) | null = null;
  private cachedTriggerRef: RefCallback<HTMLElement> | null = null;
  private cachedTooltipRef: RefCallback<HTMLElement> | null = null;
  private cachedRegisterPortal: ((node: HTMLElement) => () => void) | null = null;
  private cachedHandlers: {
    onMouseEnter: () => void;
    onMouseLeave: (event: RelatedTargetEvent) => void;
    onFocus: () => void;
    onBlur: (event: RelatedTargetEvent) => void;
    onPointerDown: (event: { pointerType?: string; target: EventTarget | null }) => void;
  } | null = null;
  private readonly setState: Dispatch<
    SetStateAction<{ open: boolean; position: TooltipPosition | null }>
  >;

  constructor(
    setState: Dispatch<SetStateAction<{ open: boolean; position: TooltipPosition | null }>>,
    hoverDelayMs: number,
    suppressed: boolean,
    placement: "below" | "beside",
    besideOf: RefObject<HTMLElement | null> | undefined,
  ) {
    this.setState = setState;
    this.hoverDelayMs = hoverDelayMs;
    this.suppressed = suppressed;
    this.placement = placement;
    this.besideOf = besideOf;
  }

  get id(): string {
    if (this.cachedId === null) this.cachedId = `purr-tt-${++nextTooltipId}`;
    return this.cachedId;
  }

  clearOpenTimer(): void {
    if (this.openTimer === null) return;
    clearTimeout(this.openTimer);
    this.openTimer = null;
  }

  openNow(): void {
    if (this.suppressed) return;
    this.setState((prev) => (prev.open ? prev : { open: true, position: prev.position }));
  }

  closeNow(): void {
    this.clearOpenTimer();
    this.setState((prev) => (prev.open || prev.position !== null ? CLOSED_STATE : prev));
  }

  get close(): () => void {
    if (this.cachedClose === null) this.cachedClose = () => this.closeNow();
    return this.cachedClose;
  }

  computePosition(): TooltipPosition | null {
    const trigger = this.triggerNode;
    const tooltip = this.tooltipNode;
    if (!trigger || !tooltip) return null;

    const triggerRect = trigger.getBoundingClientRect();
    const tooltipRect = tooltip.getBoundingClientRect();

    if (this.placement === "beside") {
      const anchorNode = this.besideOf?.current ?? trigger.closest(SURFACE_SELECTOR) ?? trigger;
      const anchorRect = anchorNode ? anchorNode.getBoundingClientRect() : triggerRect;
      return placeTooltipBeside(
        triggerRect,
        { width: tooltipRect.width, height: tooltipRect.height },
        anchorRect,
      );
    }

    return placeTooltip(triggerRect, { width: tooltipRect.width, height: tooltipRect.height });
  }

  setTrigger(node: HTMLElement | null): void {
    this.triggerNode = node;
  }

  setTooltip(node: HTMLElement | null): void {
    this.tooltipNode = node;
  }

  get triggerRef(): RefCallback<HTMLElement> {
    if (this.cachedTriggerRef === null) this.cachedTriggerRef = (node) => this.setTrigger(node);
    return this.cachedTriggerRef;
  }

  get tooltipRef(): RefCallback<HTMLElement> {
    if (this.cachedTooltipRef === null) this.cachedTooltipRef = (node) => this.setTooltip(node);
    return this.cachedTooltipRef;
  }

  get registerPortal(): (node: HTMLElement) => () => void {
    if (this.cachedRegisterPortal === null) {
      this.cachedRegisterPortal = (node) => {
        if (this.portalNodes === null) this.portalNodes = new Set();
        this.portalNodes.add(node);
        return () => {
          this.portalNodes?.delete(node);
        };
      };
    }
    return this.cachedRegisterPortal;
  }

  handleFocus(): void {
    if (this.suppressReopenOnFocus) {
      this.suppressReopenOnFocus = false;
      return;
    }
    this.openNow();
  }

  handleMouseEnter(): void {
    this.clearOpenTimer();
    if (this.hoverDelayMs <= 0) {
      this.openNow();
      return;
    }
    this.openTimer = setTimeout(() => this.openNow(), this.hoverDelayMs);
  }

  handleMouseLeave(event: RelatedTargetEvent): void {
    if (
      staysWithinTriggerOrTooltip(
        event.relatedTarget,
        this.triggerNode,
        this.tooltipNode,
        this.portalNodes ?? undefined,
      )
    ) {
      return;
    }
    this.closeNow();
  }

  handleBlur(event: RelatedTargetEvent): void {
    if (
      staysWithinTriggerOrTooltip(
        event.relatedTarget,
        this.triggerNode,
        this.tooltipNode,
        this.portalNodes ?? undefined,
      )
    ) {
      return;
    }
    this.closeNow();
  }

  handlePointerDown(event: { pointerType?: string; target: EventTarget | null }): void {
    if (event.pointerType === "") return;
    if (
      staysWithinTriggerOrTooltip(
        event.target,
        null,
        this.tooltipNode,
        this.portalNodes ?? undefined,
      )
    ) {
      return;
    }
    this.closeNow();
  }

  get handlers() {
    if (this.cachedHandlers === null) {
      this.cachedHandlers = {
        onMouseEnter: () => this.handleMouseEnter(),
        onMouseLeave: (event) => this.handleMouseLeave(event),
        onFocus: () => this.handleFocus(),
        onBlur: (event) => this.handleBlur(event),
        onPointerDown: (event) => this.handlePointerDown(event),
      };
    }
    return this.cachedHandlers;
  }
}

const CLOSED_STATE: { open: boolean; position: TooltipPosition | null } = {
  open: false,
  position: null,
};

/** Low-allocation hook shared by `useTooltip` and `<Tooltip>` (no eager bound closures). */
export const useTooltipController = (
  options: UseTooltipOptions = {},
): { open: boolean; position: TooltipPosition | null; ctrl: TooltipController } => {
  const { hoverDelayMs = 400, placement = "below", besideOf } = options;
  const covered = useDockCovered();
  const suppressed = covered || (options.suppressed ?? false);
  const [state, setState] = useState(CLOSED_STATE);
  const { open, position } = state;

  const ctrlRef = useRef<TooltipController | null>(null);
  if (ctrlRef.current === null) {
    ctrlRef.current = new TooltipController(
      setState,
      hoverDelayMs,
      suppressed,
      placement,
      besideOf,
    );
  }
  const ctrl = ctrlRef.current;
  ctrl.hoverDelayMs = hoverDelayMs;
  ctrl.suppressed = suppressed;
  ctrl.placement = placement;
  ctrl.besideOf = besideOf;

  // Close before paint when suppressed; measure placement before paint when open.
  useLayoutEffect(() => {
    if (suppressed) {
      ctrl.closeNow();
      return;
    }
    if (!open) {
      setState((prev) => (prev.position !== null ? CLOSED_STATE : prev));
      return;
    }
    const next = ctrl.computePosition();
    if (next) setState((prev) => (prev.open ? { open: true, position: next } : prev));
  }, [suppressed, open, placement, besideOf, ctrl]);

  // A pending hover-intent timer must never fire past unmount (a trigger removed mid-hover).
  useEffect(() => () => ctrl.clearOpenTimer(), [ctrl]);

  // All open-only global listeners (Escape dismiss stack, scroll, resize, Safari pointermove
  // safety net, pointercancel, and tooltip ResizeObserver) live in one effect gated on `open`.
  useEffect(() => {
    if (!open) return undefined;

    const closeAndRefocusTrigger = (): void => {
      const focusWasInsideWidget = staysWithinTriggerOrTooltip(
        document.activeElement,
        ctrl.triggerNode,
        ctrl.tooltipNode,
        ctrl.portalNodes ?? undefined,
      );
      ctrl.closeNow();
      if (!focusWasInsideWidget) return;
      ctrl.suppressReopenOnFocus = true;
      ctrl.triggerNode?.focus();
      queueMicrotask(() => {
        ctrl.suppressReopenOnFocus = false;
      });
    };
    const popDismiss = pushDismissible(closeAndRefocusTrigger);

    const onScroll = (event: Event): void => {
      if (
        ctrl.tooltipNode &&
        event.target instanceof Node &&
        ctrl.tooltipNode.contains(event.target)
      ) {
        return;
      }
      setState(CLOSED_STATE);
    };
    const onResize = (): void => setState(CLOSED_STATE);
    const onPointerMove = (event: PointerEvent): void => {
      const trigger = ctrl.triggerNode;
      if (trigger && document.activeElement === trigger) return;
      if (
        pointInsideRect(event.clientX, event.clientY, trigger) ||
        pointInsideRect(event.clientX, event.clientY, ctrl.tooltipNode)
      ) {
        return;
      }
      if (ctrl.portalNodes) {
        for (const portal of ctrl.portalNodes) {
          if (pointInsideRect(event.clientX, event.clientY, portal)) return;
        }
      }
      setState(CLOSED_STATE);
    };
    const onPointerCancel = (): void => setState(CLOSED_STATE);

    window.addEventListener("scroll", onScroll, true);
    window.addEventListener("resize", onResize);
    document.addEventListener("pointermove", onPointerMove);
    document.addEventListener("pointercancel", onPointerCancel);

    let observer: ResizeObserver | null = null;
    if (typeof ResizeObserver !== "undefined" && ctrl.tooltipNode) {
      observer = new ResizeObserver(() => {
        const next = ctrl.computePosition();
        if (next) setState((prev) => (prev.open ? { open: true, position: next } : prev));
      });
      observer.observe(ctrl.tooltipNode);
    }

    return () => {
      popDismiss();
      window.removeEventListener("scroll", onScroll, true);
      window.removeEventListener("resize", onResize);
      document.removeEventListener("pointermove", onPointerMove);
      document.removeEventListener("pointercancel", onPointerCancel);
      observer?.disconnect();
    };
  }, [open, placement, besideOf, ctrl]);

  return { open, position, ctrl };
};

export const useTooltip = (options: UseTooltipOptions = {}): UseTooltipResult => {
  const { open, position, ctrl } = useTooltipController(options);
  const handlers = ctrl.handlers;
  return {
    open,
    get id() {
      return ctrl.id;
    },
    position,
    triggerRef: ctrl.triggerRef,
    tooltipRef: ctrl.tooltipRef,
    close: ctrl.close,
    registerPortal: ctrl.registerPortal,
    triggerProps: {
      tabIndex: 0,
      "aria-describedby": open ? ctrl.id : undefined,
      onMouseEnter: handlers.onMouseEnter,
      onMouseLeave: handlers.onMouseLeave,
      onFocus: handlers.onFocus,
      onBlur: handlers.onBlur,
      onPointerDown: handlers.onPointerDown,
    },
  };
};
