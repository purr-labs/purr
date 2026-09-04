import {
  cloneElement,
  isValidElement,
  useEffect,
  useLayoutEffect,
  useRef,
  type ReactElement,
  type ReactNode,
  type FocusEvent as ReactFocusEvent,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
  type Ref,
  type RefCallback,
  type SyntheticEvent,
} from "react";
import { createPortal } from "react-dom";

import { useTooltip } from "../lib/useTooltip.ts";
import {
  TooltipAncestorsContext,
  TOOLTIP_TRIGGER_ATTR,
  useTooltipNesting,
} from "../lib/tooltipNesting.ts";

/**
 * The subset of a trigger's own props this cares about — every intrinsic
 * element (button, span, input, a, div…) already supports all of these, so
 * any real trigger element structurally satisfies this without a cast.
 * `onMouseLeave`/`onBlur` are typed with their real event (not the generic
 * `SyntheticEvent`) because deciding whether either is a REAL leave needs
 * `relatedTarget` — see `onMouseLeave`/`onBlur` below and
 * `lib/useTooltip.ts`'s `staysWithinTriggerOrTooltip`.
 */
interface TriggerHandlerProps {
  "aria-describedby"?: string;
  onMouseEnter?: (event: ReactMouseEvent<HTMLElement>) => void;
  onMouseLeave?: (event: ReactMouseEvent<HTMLElement>) => void;
  onFocus?: (event: ReactFocusEvent<HTMLElement>) => void;
  onBlur?: (event: ReactFocusEvent<HTMLElement>) => void;
  onPointerDown?: (event: ReactPointerEvent<HTMLElement>) => void;
  ref?: Ref<HTMLElement>;
  disabled?: boolean;
  tabIndex?: number;
}

export interface TooltipProps {
  /** Plain string for the common case (styled the same as a native `title`,
   * just richer); a `ReactNode` for the rare tooltip that needs structure
   * (multiple lines, emphasis). */
  content: ReactNode;
  /** The trigger — must be a single element so its DOM node can carry the
   * hover/focus handlers and `aria-describedby`. */
  children: ReactElement<TriggerHandlerProps>;
  /** Forwarded straight to `useTooltip`'s own option of the same name —
   * see its doc for the hover-intent-delay default (400ms) and the 0ms
   * escape hatch. Optional: most callers keep the default. */
  hoverDelayMs?: number;
  /** Merged onto the rendered `.tooltip` span's className — the tab card's
   * `tooltip-wide` modifier (360px, wider than the primitive's own
   * `max-width: 320px`) is the one caller of this today. */
  className?: string;
  /**
   * Keeps the tooltip shut while true — for a caller that owns a GESTURE the
   * tooltip would otherwise talk over. The PR tab strip's drag-to-reorder is
   * the one caller today: a drag pulls the pointer straight across every tab
   * between grab and drop, and each one would pop its 360px hover card open
   * over the strip the user is trying to aim at (instantly, once the warm
   * window is hot — so it isn't even a hover-intent race).
   *
   * Implemented as ONE mechanism (see the layout effect in the body), not as a
   * render-time `open &&` plus enter/focus guards plus a close: those three
   * cover each other in every reachable scenario, which is another way of
   * saying no test can hold any one of them to account. Closing the hook's own
   * state is the mechanism that does real work — it also cancels a pending
   * hover-intent timer, so a drop under a stationary pointer stays quiet until
   * the user moves onto a tab again, rather than springing a card open the
   * moment suppression lifts.
   */
  suppressed?: boolean;
  /** Fires whenever `open` changes — purely an observability hook (no
   * effect on dismissal), for a caller that needs to coordinate several
   * tooltips against each other (the PR tab strip's hover-intent "warm
   * window": while any tab's card is open, an adjacent one should open
   * with no delay — see `PrTabs.tsx`). */
  onOpenChange?: (open: boolean) => void;
}

/** Tags the browser treats as focusable by default (an `<a>` needs `href`
 * too, but every real trigger here that uses `<a>` has one). An element
 * with an explicit numeric `tabIndex` counts too — some other mechanism
 * already opted it into the tab order. */
const NATIVELY_FOCUSABLE_TAGS = new Set(["a", "button", "input", "select", "textarea"]);

const isNativelyFocusable = (element: ReactElement<TriggerHandlerProps>): boolean => {
  if (typeof element.type === "string" && NATIVELY_FOCUSABLE_TAGS.has(element.type)) return true;
  return typeof element.props.tabIndex === "number";
};

/**
 * True when a bubbled mouse/focus event's REAL target belongs to a more
 * deeply nested `<Tooltip>`/churn-widget trigger than the one whose handler
 * is currently running — see the "topmost trigger wins" doc above.
 *
 * ENTER/FOCUS only. Do not use this for LEAVE/BLUR: `event.target` on a
 * bubbled `mouseleave`/`blur` is the INNERMOST node the pointer/focus was
 * actually on, not `event.currentTarget` — so leaving a trigger THROUGH one
 * of its own nested triggers (a PR tab's `×` button, itself its own tooltip
 * trigger) makes this return true for a leave that really did happen,
 * swallowing it and leaving the tooltip open forever (#13). Leave/blur are
 * decided by `relatedTarget` instead — see `lib/useTooltip.ts`'s
 * `staysWithinTriggerOrTooltip`, and `onMouseLeave`/`onBlur` below.
 */
const isNestedTriggerEvent = (event: SyntheticEvent): boolean => {
  const target = event.target;
  if (!(target instanceof Element)) return false;
  const nearestTrigger = target.closest(`[${TOOLTIP_TRIGGER_ATTR}]`);
  return nearestTrigger !== null && nearestTrigger !== event.currentTarget;
};

/** Composes an arbitrary number of refs (the child's own — if any — plus
 * this primitive's own `triggerRef`) into one callback ref, so wrapping an
 * element in `<Tooltip>` never silently drops a ref the caller already
 * attached to it. */
const composeRefs =
  <T,>(...refs: ReadonlyArray<Ref<T> | undefined>): RefCallback<T> =>
  (node) => {
    for (const ref of refs) {
      if (!ref) continue;
      if (typeof ref === "function") ref(node);
      else ref.current = node;
    }
  };

/** Combines whatever `aria-describedby` the child already carries with this
 * tooltip's own id while open, rather than overwriting it — a trigger that
 * already references another description (rare, but not this primitive's
 * business to clobber) keeps both. */
const mergeDescribedBy = (
  existing: string | undefined,
  ownId: string | undefined,
): string | undefined => [existing, ownId].filter(Boolean).join(" ") || undefined;

/**
 * The one rich-tooltip primitive for the app: hover-intent (with the same
 * ~400ms delay as a native browser `title`) or focus opens a small styled
 * popup positioned off the trigger, flipping above it and clamping into the
 * viewport when there isn't room — the exact mechanics the churn widgets'
 * tooltip already used (`useChurnTooltip`, now generalized as `useTooltip`
 * in `lib/useTooltip.ts`), just without their instant-open behavior.
 *
 * Wrap any single trigger element in `<Tooltip content="...">{trigger}</Tooltip>`
 * — the trigger's own `title` attribute should be removed wherever this is
 * used; a second, native tooltip stacked on top would double up. Because the
 * trigger's node is what actually carries `aria-describedby` and the
 * hover/focus handlers, callers whose trigger's ONLY accessible name used to
 * come from `title` need to add an explicit `aria-label` on that same
 * element — removing `title` alone would leave it unnamed.
 *
 * The popup itself is portaled to `document.body` rather than rendered as a
 * plain DOM sibling of the trigger: `position: fixed` is only fixed
 * relative to the VIEWPORT when every ancestor is untransformed — a
 * `transform` (or `will-change`/`filter`) on ANY ancestor establishes its
 * own containing block for fixed descendants, per spec, silently shrinking
 * the tooltip into that ancestor's own box instead (this actually happened:
 * the diff gutter's hover-revealed `.line-actions` uses `transform` to
 * position itself, which squashed an un-portaled tooltip down to ~70px).
 * The churn tooltip (`ChurnWidget.tsx`) gets away without a portal only
 * because none of ITS callers happen to sit under a transformed ancestor —
 * not because sibling rendering is actually safe in general.
 *
 * Two deliberate tradeoffs, both documented rather than silently applied:
 *
 * - `tabIndex` is opt-in, not forced onto every trigger. A trigger that's
 *   ALREADY natively focusable (a button, a link, an input — an actual
 *   interactive affordance) keeps its own focus/blur wiring, so it stays
 *   hoverable-on-focus per WCAG 1.4.13. A trigger that ISN'T (a file row's
 *   `<li>`, a `<span>` pill, a plain path label — decorative info, not an
 *   affordance) gets hover-only: no `tabIndex`, no focus/blur handlers at
 *   all. Forcing `tabIndex={0}` onto every one of these unconditionally
 *   used to add a real tab stop to EVERY file row, EVERY pill, EVERY
 *   resize handle — bloating the tab order far more than the WCAG point it
 *   bought was worth for content that was never interactive to begin with.
 * - Disabled triggers (`disabled` on the child) can't fire hover/focus
 *   events themselves in most browsers, so the trigger handlers instead go
 *   on a wrapping `<span>` — the standard pattern for "tooltip on a
 *   disabled control" — with the (untouched, still inert) child rendered
 *   inside it.
 *
 * Nested `<Tooltip>`s (a comment-count badge inside a file row, a PR tab's
 * own close button, a pending-count pill inside the Review button) suppress
 * their ancestors the moment they open — "topmost trigger wins" — via
 * `useTooltipNesting` (`lib/tooltipNesting.ts`), plus an explicit check here
 * that ignores a bubbled mouse/focus event whose REAL target belongs to a
 * more deeply nested trigger than this one (`isNestedTriggerEvent`) — React
 * implements `onFocus` over the (bubbling) native `focusin`, so focusing a
 * nested trigger fires the outer one's `onFocus` too, in the very same
 * synchronous dispatch, with no intent delay to race against.
 */
export const Tooltip = ({
  content,
  children,
  hoverDelayMs,
  className,
  suppressed = false,
  onOpenChange,
}: TooltipProps): ReactNode => {
  const { open, id, position, triggerRef, tooltipRef, triggerProps, close } = useTooltip({
    hoverDelayMs,
  });
  const descendantAncestors = useTooltipNesting(open, close);

  /**
   * `suppressed`'s whole implementation (see its doc). Keyed on `open` as well
   * as `suppressed`, so it covers both directions: a card already open when
   * suppression starts, AND one whose hover-intent timer fires DURING it.
   *
   * A LAYOUT effect, not a plain one: `useEffect` runs after paint, so the
   * card would be on screen for a frame before closing — a visible flash at
   * exactly the moment the user is dragging under it. This runs in the same
   * commit, before the browser paints, so the node never becomes visible.
   */
  useLayoutEffect(() => {
    if (suppressed && open) close();
  }, [suppressed, open, close]);

  // The latest `open`, readable from the unmount-only effect below without
  // making IT depend on `open` (a component reading/writing its own ref
  // during render — not another's — is a safe, standard "latest value"
  // pattern; see that effect's own doc for why it can't just be a normal
  // cleanup on the effect below).
  const openRef = useRef(open);
  openRef.current = open;

  // Reports actual open/close TRANSITIONS, never `useTooltip`'s own initial
  // `open === false` on mount — that value isn't a transition (nothing was
  // ever open), so a caller coordinating several tooltips (the PR tab
  // strip's warm-hover window, `PrTabs.tsx`) must see `[true, false, ...]`,
  // never a spurious leading `false` on every single mount.
  //
  // `previousOpen` (the last value actually REPORTED), not a one-shot
  // "have I run yet" flag: `main.tsx` renders under `<StrictMode>`, which
  // double-invokes every mount effect in dev — this same effect body runs
  // twice with the SAME unchanged `open` value before anything real
  // happens. A one-shot flag only skips the FIRST of those two runs (it
  // flips to "already handled" after run #1, so run #2 falls through and
  // reports `open` — still `false` — as if it were a real transition,
  // producing a spurious leading `[false]`). Comparing against the actual
  // previous value is idempotent no matter how many times React invokes
  // the effect for the same value, StrictMode's double-invoke included.
  const previousOpen = useRef(open);
  useEffect(() => {
    if (previousOpen.current === open) return;
    previousOpen.current = open;
    onOpenChange?.(open);
    // oxlint-disable-next-line react-hooks/exhaustive-deps -- `onOpenChange` is
    // typically an inline closure; firing on identity changes there (rather
    // than only on `open` changes) would defeat the point of this effect.
  }, [open]);

  // Fires exactly once, on UNMOUNT, and only if still open at that moment.
  // The effect above only reacts to `open` CHANGING — a tab closed (its
  // whole `Tooltip` unmounting) while its card was still open never
  // triggers a change to `open` at all, so the caller was never told the
  // card closed. For the PR tab strip's warm-hover window, that left the
  // closed tab's key stuck in `openCards` forever, latching `hoverDelayMs`
  // at 0 for the rest of the page session.
  useEffect(
    () => () => {
      if (openRef.current) onOpenChange?.(false);
    },
    // oxlint-disable-next-line react-hooks/exhaustive-deps -- deliberately
    // empty: this cleanup must run ONLY on unmount, never between `open`
    // transitions (the effect above already reports those).
    [],
  );

  if (!isValidElement(children)) return children;

  const childProps = children.props;
  const disabled = childProps.disabled === true;
  const focusable = !disabled && isNativelyFocusable(children);

  /**
   * A pointer activation dismisses the tip (see `useTooltip`'s `onPointerDown`),
   * without swallowing whatever the trigger already did with the event — the
   * resize handles, for one, start their drag here.
   */
  const onPointerDown = (event: ReactPointerEvent<HTMLElement>): void => {
    childProps.onPointerDown?.(event);
    triggerProps.onPointerDown(event);
  };

  const onMouseEnter = (event: ReactMouseEvent<HTMLElement>): void => {
    if (isNestedTriggerEvent(event)) return;
    triggerProps.onMouseEnter();
  };
  // No `isNestedTriggerEvent` guard here — see that function's doc for why a
  // real leave of THIS trigger, made through one of its own nested triggers,
  // would otherwise be swallowed (#13). `relatedTarget` decides instead,
  // inside `triggerProps.onMouseLeave` (`lib/useTooltip.ts`).
  const onMouseLeave = (event: ReactMouseEvent<HTMLElement>): void => {
    triggerProps.onMouseLeave(event);
  };
  const onFocus = (event: ReactFocusEvent<HTMLElement>): void => {
    if (isNestedTriggerEvent(event)) return;
    triggerProps.onFocus();
  };
  // Same reasoning as `onMouseLeave` above.
  const onBlur = (event: ReactFocusEvent<HTMLElement>): void => {
    triggerProps.onBlur(event);
  };

  const describedBy = mergeDescribedBy(childProps["aria-describedby"], open ? id : undefined);

  const tooltipNode =
    open &&
    createPortal(
      <span
        id={id}
        ref={tooltipRef}
        role="tooltip"
        className={`tooltip${position?.above ? " tooltip-above" : ""}${className ? ` ${className}` : ""}`}
        style={{
          position: "fixed",
          top: position?.top ?? 0,
          left: position?.left ?? 0,
          visibility: position ? "visible" : "hidden",
        }}
      >
        {content}
      </span>,
      document.body,
    );

  if (disabled) {
    return (
      <TooltipAncestorsContext.Provider value={descendantAncestors}>
        <span
          ref={triggerRef}
          {...{ [TOOLTIP_TRIGGER_ATTR]: "" }}
          tabIndex={0}
          className="tooltip-disabled-wrap"
          aria-describedby={describedBy}
          onMouseEnter={onMouseEnter}
          onMouseLeave={onMouseLeave}
          onFocus={onFocus}
          onBlur={onBlur}
        >
          {children}
        </span>
        {tooltipNode}
      </TooltipAncestorsContext.Provider>
    );
  }

  const trigger = cloneElement(children, {
    ref: composeRefs(childProps.ref, triggerRef),
    [TOOLTIP_TRIGGER_ATTR]: "",
    "aria-describedby": describedBy,
    onMouseEnter,
    onMouseLeave,
    onPointerDown,
    ...(focusable ? { onFocus, onBlur, tabIndex: childProps.tabIndex ?? 0 } : {}),
  } as Partial<TriggerHandlerProps>);

  return (
    <TooltipAncestorsContext.Provider value={descendantAncestors}>
      {trigger}
      {tooltipNode}
    </TooltipAncestorsContext.Provider>
  );
};
