// The scope chip's dropdown — shared by `PrSelector`'s chip (the finder) and
// `PrBrowser`'s (the dashboard toolbar's chip AND its global-scope
// "Search in owner/repo…" stand-in), re-implemented on Base UI Menu.
//
// Mounted ONLY while open (`{menuOpen && <ScopeMenu .../>}`, both callers) —
// so its own mount/unmount IS the open/close transition, and a plain
// mount-once effect is the open behavior; unmount (via `onClose`, Escape, or
// an outside click all eventually flipping the caller's `menuOpen` to
// false) is the close behavior. `choices` come from `lib/finderScope.ts`'s
// `scopeMenuChoices`, shared for the same reason.

import { useEffect, useRef, type ReactNode } from "react";
import { Menu } from "@base-ui/react";
import { css } from "styled-system/css";

import { pushDismissible } from "../lib/dismissStack.ts";
import type { ScopeMenuChoice } from "../lib/finderScope.ts";

const scopeMenuClass = css({
  padding: "2",
  borderWidth: "1px",
  borderStyle: "solid",
  borderColor: "border",
  borderRadius: "control",
  background: "bg.raised",
  display: "flex",
  flexDirection: "column",
});

const scopeMenuItemClass = css({
  width: "full",
  textAlign: "left",
  border: "none",
  background: "transparent",
  color: "text",
  font: "[inherit]",
  paddingBlock: "2.5",
  paddingInline: "4",
  borderRadius: "smAlt",
  cursor: "pointer",
  "&:hover": {
    background: "bg.sunken",
  },
});

/**
 * Moves DOM focus between the menu's own buttons. A real focus container,
 * not a list of things only a mouse can reach: opening it focuses the first
 * item, the arrows walk them (wrapping), and Enter/Space activate natively.
 */
const moveMenuFocus = (menu: HTMLElement | null, delta: number): void => {
  const items = [...(menu?.querySelectorAll("button") ?? [])];
  if (items.length === 0) return;
  const at = items.findIndex((item) => item === document.activeElement);
  const next =
    at === -1
      ? items[delta > 0 ? 0 : items.length - 1]
      : items[(at + delta + items.length) % items.length];
  next?.focus();
};

export const ScopeMenu = ({
  choices,
  onClose,
}: {
  choices: ScopeMenuChoice[];
  /**
   * Fires on Escape (via the shared dismiss stack, WCAG 1.4.13) and on a
   * mousedown outside the menu/its trigger — NOT on choosing an item (each
   * choice's own `run` already changes the scope; the caller's `chooseScope`
   * decides whether that also closes the menu). The caller owns exactly what
   * "closed" means for it — `setMenuOpen(false)` plus refocusing whichever
   * button opened this, mirroring every other dismissible popover in purr.
   */
  onClose: () => void;
}): ReactNode => {
  const menuRef = useRef<HTMLDivElement>(null);

  // Focus follows the menu open, so a keyboard user lands ON the choices
  // rather than having to guess that they exist.
  useEffect(() => {
    menuRef.current?.querySelector("button")?.focus();
  }, []);

  useEffect(() => {
    // The chip/trigger itself counts as inside: it owns the toggle, and
    // closing here first would let its own click reopen the menu just
    // dismissed.
    const onPointerDown = (event: MouseEvent): void => {
      const target = event.target;
      if (target instanceof Element && target.closest("[data-scope-menu-part]")) return;
      onClose();
    };
    const untrack = pushDismissible(onClose);
    document.addEventListener("mousedown", onPointerDown, true);
    return () => {
      untrack();
      document.removeEventListener("mousedown", onPointerDown, true);
    };
    // `onClose` deliberately not a dependency: this component only ever
    // mounts fresh for each open (see the file's own doc), so the closure
    // captured here is always the CURRENT `onClose` for this particular
    // opening — matching the pre-extraction effect's own `[menuOpen]`-only
    // dependency in `PrSelector.tsx`.
    // oxlint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  return (
    <Menu.Root
      open={true}
      modal={false}
      onOpenChange={(open, details) => {
        if (!open && (details as { reason?: string })?.reason !== "outside-press") {
          onClose();
        }
      }}
    >
      <div
        className={scopeMenuClass}
        data-scope-menu-part="menu"
        role="list"
        aria-label="Choose a scope"
        ref={menuRef}
        onKeyDown={(event) => {
          if (event.key === "ArrowDown" || event.key === "ArrowUp") {
            event.preventDefault();
            event.stopPropagation();
            moveMenuFocus(menuRef.current, event.key === "ArrowDown" ? 1 : -1);
            return;
          }
          // Enter/Space are the button's own activation; stopping them HERE is
          // what keeps them from ALSO reaching a global handler. On the
          // dashboard, an Enter on the focused "Everywhere" item bubbled to the
          // row handler and opened a pull request instead of changing scope.
          if (event.key === "Enter" || event.key === " ") event.stopPropagation();
        }}
      >
        {choices.map((choice) => (
          <div key={choice.key} role="listitem">
            <button
              type="button"
              className={scopeMenuItemClass}
              // The action is on CLICK, not mousedown: keyboard activation
              // synthesizes a click and never a mousedown, so a mousedown-only
              // handler made every item mouse-only. mousedown still suppresses
              // the focus shift so the trigger does not blur under a pointer.
              onMouseDown={(event) => event.preventDefault()}
              onClick={(event) => {
                event.stopPropagation();
                choice.run();
              }}
            >
              {choice.label}
            </button>
          </div>
        ))}
      </div>
    </Menu.Root>
  );
};
