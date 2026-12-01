import {
  cloneElement,
  isValidElement,
  useEffect,
  useRef,
  type ReactElement,
  type ReactNode,
  type FocusEvent as ReactFocusEvent,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
  type Ref,
  type RefCallback,
  type RefObject,
  type SyntheticEvent,
} from "react";
import { createPortal } from "react-dom";
import { Tooltip as BaseTooltip } from "@base-ui/react";

import { cva, css, cx } from "styled-system/css";

import { useTooltipController } from "../../lib/useTooltip.ts";
import {
  TooltipAncestorsContext,
  TOOLTIP_TRIGGER_ATTR,
  useTooltipNesting,
} from "../../lib/tooltipNesting.ts";
import { Surface } from "../Surface/Surface.tsx";
import { positionStyle } from "../surface.ts";

const tooltipRecipe = cva({
  base: {
    zIndex: "tooltip",
    paddingBlock: "3",
    paddingInline: "4.5",
    fontSize: "caption",
    lineHeight: "[1.4]",
    color: "text",
    maxWidth: "[320px]",
    whiteSpace: "normal",
    // A long unbroken token (URL, path, hash in a commit message) would
    // otherwise run past the max-width and out of the box.
    overflowWrap: "anywhere",
    "& kbd": {
      fontFamily: "mono",
      fontSize: "small",
      paddingBlock: "0",
      paddingInline: "2",
      borderWidth: "1px",
      borderStyle: "solid",
      borderColor: "border.muted",
      borderRadius: "sm",
      background: "bg.sunken",
      color: "accent",
      whiteSpace: "nowrap",
    },
  },
  variants: {
    width: {
      default: {},
      wide: {
        maxWidth: "[360px]",
        width: "[360px]",
      },
    },
    layer: {
      default: {},
      popover: {
        zIndex: "popoverLayer",
      },
    },
  },
  defaultVariants: {
    width: "default",
    layer: "default",
  },
});

const disabledWrapClass = css({
  display: "inline-block",
});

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
  /** Merged onto the rendered `.tooltip` span's className. */
  className?: string;
  /**
   * Keeps the tooltip shut while true — for a caller that owns a GESTURE the
   * tooltip would otherwise talk over.
   */
  suppressed?: boolean;
  /** Fires whenever `open` changes — purely an observability hook (no
   * effect on dismissal), for a caller that needs to coordinate several
   * tooltips against each other. */
  onOpenChange?: (open: boolean) => void;
  /** Whether the tooltip renders below/above the trigger (default "below")
   * or beside an anchor element ("beside"). */
  placement?: "below" | "beside";
  /** An optional external anchor element ref to position beside when
   * `placement === "beside"`. Defaults to the trigger element itself. */
  besideOf?: RefObject<HTMLElement | null>;
  /** Width preset: "wide" (360px) or "default" (320px). */
  width?: "default" | "wide";
  /** Layer preset: "popover" (z-index: 60) or "default" (z-index: 30). */
  layer?: "default" | "popover";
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
 */
const isNestedTriggerEvent = (event: SyntheticEvent): boolean => {
  const target = event.target;
  if (!(target instanceof Element)) return false;
  const nearestTrigger = target.closest(`[${TOOLTIP_TRIGGER_ATTR}]`);
  return nearestTrigger !== null && nearestTrigger !== event.currentTarget;
};

/**
 * True for focus the browser would not draw a ring for: a mouse click on
 * the trigger, or a popover handing focus back to the trigger that opened
 * it after a pointer pick. Only keyboard focus (`:focus-visible`) opens a
 * description; otherwise a toolbar button's tip, opened by the focus its
 * own popover returned, stays up while the pointer works elsewhere, sitting
 * over (and swallowing clicks on) whatever lies beneath it. Only an element
 * that really holds focus is asked: a synthetic `focus` event dispatched on
 * an unfocused node (as tests do) carries no modality to read.
 */
const isFocusWithoutRing = (target: EventTarget): boolean =>
  target instanceof Element && target.matches(":focus") && !target.matches(":focus-visible");

/** Composes an arbitrary number of refs into one callback ref. */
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
 * tooltip's own id while open. */
const mergeDescribedBy = (
  existing: string | undefined,
  ownId: string | undefined,
): string | undefined => [existing, ownId].filter(Boolean).join(" ") || undefined;

const NOOP_CLOSE = (): void => {};

/**
 * The one rich-tooltip primitive for the app: hover-intent or focus opens a
 * small styled popup positioned off the trigger, flipping above it and
 * clamping into the viewport when there isn't room.
 */
export const Tooltip = ({
  content,
  children,
  hoverDelayMs,
  className,
  suppressed = false,
  onOpenChange,
  placement = "below",
  besideOf,
  width = "default",
  layer = "default",
}: TooltipProps): ReactNode => {
  const { open, position, ctrl } = useTooltipController({
    hoverDelayMs,
    suppressed,
    placement,
    besideOf,
  });
  const descendantAncestors = useTooltipNesting(open, open ? ctrl.close : NOOP_CLOSE);

  const openTrack = useRef({ open, previousOpen: open, onOpenChange });
  openTrack.current.open = open;
  openTrack.current.onOpenChange = onOpenChange;

  useEffect(() => {
    const track = openTrack.current;
    if (track.previousOpen !== open) {
      track.previousOpen = open;
      track.onOpenChange?.(open);
    }
  }, [open]);

  useEffect(
    () => () => {
      if (openTrack.current.open) openTrack.current.onOpenChange?.(false);
    },
    [],
  );

  if (!isValidElement(children)) return children;
  if (content == null || content === "" || content === false) return children;

  const childProps = children.props;
  const disabled = childProps.disabled === true;
  const focusable = !disabled && isNativelyFocusable(children);

  const onPointerDown = (event: ReactPointerEvent<HTMLElement>): void => {
    childProps.onPointerDown?.(event);
    ctrl.handlePointerDown(event);
  };

  const onMouseEnter = (event: ReactMouseEvent<HTMLElement>): void => {
    if (isNestedTriggerEvent(event)) return;
    ctrl.handleMouseEnter();
  };

  const onMouseLeave = (event: ReactMouseEvent<HTMLElement>): void => {
    ctrl.handleMouseLeave(event);
  };

  const onFocus = (event: ReactFocusEvent<HTMLElement>): void => {
    if (isNestedTriggerEvent(event)) return;
    if (isFocusWithoutRing(event.target)) return;
    ctrl.handleFocus();
  };

  const onBlur = (event: ReactFocusEvent<HTMLElement>): void => {
    ctrl.handleBlur(event);
  };

  const describedBy = mergeDescribedBy(childProps["aria-describedby"], open ? ctrl.id : undefined);

  const isBeside = placement === "beside" && position?.side !== undefined;
  const isAbove = Boolean(position?.above);
  const inOverlay =
    layer === "popover" ||
    (open &&
      typeof document !== "undefined" &&
      document.querySelector(
        '[data-surface="sheet"], [data-surface="popover"], [role="dialog"]',
      ) !== null);
  const effectiveLayer = inOverlay ? "popover" : "default";

  const tooltipNode =
    open &&
    createPortal(
      <BaseTooltip.Root open={open}>
        <Surface
          kind="tooltip"
          tone="card"
          as="span"
          id={ctrl.id}
          ref={ctrl.tooltipRef}
          role="tooltip"
          className={cx(tooltipRecipe({ width, layer: effectiveLayer }), className)}
          data-width={width}
          data-layer={effectiveLayer}
          data-beside={isBeside ? "" : undefined}
          data-above={isAbove ? "" : undefined}
          data-side={position?.side}
          style={positionStyle(position)}
        >
          {content}
        </Surface>
      </BaseTooltip.Root>,
      document.body,
    );

  if (disabled) {
    return (
      <TooltipAncestorsContext.Provider value={descendantAncestors}>
        <span
          ref={ctrl.triggerRef}
          {...{ [TOOLTIP_TRIGGER_ATTR]: "" }}
          tabIndex={0}
          data-tooltip-disabled-wrap=""
          className={disabledWrapClass}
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
    ref: childProps.ref ? composeRefs(childProps.ref, ctrl.triggerRef) : ctrl.triggerRef,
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
