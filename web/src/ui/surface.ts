import type { CSSProperties } from "react";

export type SurfaceKind = "tooltip" | "popover" | "menu" | "sheet" | "hovercard" | "listbox";

export const SURFACE_SELECTOR =
  '[data-surface="tooltip"], [data-surface="popover"], [data-surface="menu"], [data-surface="sheet"], [data-surface="hovercard"], [data-surface="listbox"]';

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
