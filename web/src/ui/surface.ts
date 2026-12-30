import type { CSSProperties } from "react";

export type SurfaceKind = "tooltip" | "popover" | "menu" | "sheet" | "hovercard" | "listbox";

export const SURFACE_SELECTOR =
  '[data-surface="tooltip"], [data-surface="popover"], [data-surface="menu"], [data-surface="sheet"], [data-surface="hovercard"], [data-surface="listbox"]';

/**
 * Interactive overlay surfaces (sheets, popovers, menus, modal dialogs,
 * definition peek, scope picker, lines over the page of a walkthrough) that block single-key workspace shortcuts
 * underneath them while open. Passive hover tooltips/hovercards are excluded.
 */
export const INTERACTIVE_OVERLAY_SELECTOR =
  '[data-surface="sheet"], [data-surface="popover"], [data-surface="menu"], [role="menu"], [aria-modal="true"], [data-definition-peek], [data-walk-beside], [data-scope-menu-part="menu"]';

/**
 * Modal dialogs outside the exclusive modal switcher (`UsageNoticeDialog`,
 * `MoveComparison`, `ImageLightbox`) — `toggleExclusiveModal` must not stack
 * `PrSelector` / `SettingsModal` / `Help` on top of these.
 */
export const EXTERNAL_MODAL_SELECTOR = '[aria-modal="true"]:not([data-exclusive-modal])';

export function hasOpenInteractiveOverlay(): boolean {
  if (typeof document === "undefined") return false;
  return document.querySelector(INTERACTIVE_OVERLAY_SELECTOR) !== null;
}

export function hasOpenExternalModal(): boolean {
  if (typeof document === "undefined") return false;
  return document.querySelector(EXTERNAL_MODAL_SELECTOR) !== null;
}

export function isInsideSurface(node: Node | null): boolean {
  if (!(node instanceof Element)) return false;
  return Boolean(node.closest(SURFACE_SELECTOR));
}

export function hasOtherOpenSurface(self?: Element | null): boolean {
  const surfaces = document.querySelectorAll(SURFACE_SELECTOR);
  for (const surface of surfaces) {
    if (self && (surface === self || self.contains(surface))) continue;
    return true;
  }
  return false;
}

export interface SurfaceCloseEventDetails {
  reason: string;
  event: Event;
  cancel: () => void;
}

/**
 * Shared nested-surface close guard for `Popover` and `Sheet` (`modal={false}`):
 * prevents clicks inside a portaled child surface (such as a `Menu` or
 * `Hovercard` — including an item whose click handler just unmounted its own
 * portal) or Escape keys owned by an inner surface / `dismissStack` from
 * dismissing the outer surface.
 */
export function shouldCancelNestedClose(
  eventDetails: SurfaceCloseEventDetails | undefined,
  self: Element | null,
  options: { delegateEscape?: boolean; ignoreFocusOut?: boolean } = {},
): boolean {
  if (!eventDetails) return false;
  if (eventDetails.reason === "outside-press") {
    const target = eventDetails.event.target;
    if (target instanceof Node && (!target.isConnected || isInsideSurface(target))) {
      return true;
    }
  }
  if (eventDetails.reason === "escape-key") {
    if (options.delegateEscape || hasOtherOpenSurface(self)) {
      return true;
    }
  }
  if (eventDetails.reason === "focus-out") {
    if (options.ignoreFocusOut) return true;
    const event = eventDetails.event;
    const related = event instanceof FocusEvent ? event.relatedTarget : null;
    if (related instanceof Node && isInsideSurface(related)) {
      return true;
    }
  }
  return false;
}

export function positionStyle(
  position: { top: number; left: number } | null | undefined,
): CSSProperties {
  return {
    position: "fixed",
    top: position?.top ?? 0,
    left: position?.left ?? 0,
    visibility: position ? "visible" : "hidden",
  };
}
