import { useEffect, type RefObject } from "react";

/** Every element a dialog or sheet focus trap cares about. */
export const FOCUSABLE =
  'button:not([tabindex="-1"]), [href]:not([tabindex="-1"]), input:not([tabindex="-1"]), select:not([tabindex="-1"]), textarea:not([tabindex="-1"]), [tabindex]:not([tabindex="-1"])';

/** Returns all enabled focusable elements within a root container in DOM order. */
export const focusableIn = (root: HTMLElement): HTMLElement[] =>
  [...root.querySelectorAll<HTMLElement>(FOCUSABLE)].filter(
    (node) => !node.hasAttribute("disabled"),
  );

/**
 * Traps Tab and Shift+Tab keypresses within containerRef while active.
 *
 * If focus is outside the container, Tab moves focus into the first focusable element
 * (or last if Shift is held). If focus is on a boundary element, Tab cycles forward/backward
 * within the container rather than allowing focus to escape into the background document.
 */
export const useFocusTrap = (
  containerRef: RefObject<HTMLElement | null>,
  active: boolean,
): void => {
  useEffect(() => {
    if (!active) return undefined;

    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== "Tab" || event.defaultPrevented) return;
      const container = containerRef.current;
      if (!container) return;
      const nodes = focusableIn(container);
      if (nodes.length === 0) return;
      const first = nodes[0];
      const last = nodes[nodes.length - 1];

      if (!container.contains(document.activeElement)) {
        event.preventDefault();
        if (event.shiftKey) {
          last?.focus();
        } else {
          first?.focus();
        }
        return;
      }

      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault();
        last?.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first?.focus();
      }
    };

    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [active, containerRef]);
};
