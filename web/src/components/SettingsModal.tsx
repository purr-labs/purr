// The Settings modal (cogwheel in the header / ⌘,): app-wide preferences
// that aren't PR-related actions — theme (mode + light/dark family picks)
// and color vision today. Contextual
// toggles that only make sense while looking at a diff or file list
// (view/wrap/whitespace, tree/flat, file sort) stay where they are, next to
// the thing they affect; this only holds prefs that apply everywhere at
// once, the same bar the existing header ThemeToggle already cleared.
//
// A real dialog, not a bare panel like Help.tsx: `role="dialog"` +
// `aria-modal` + `aria-labelledby`, a Tab/Shift+Tab focus trap, focus moves
// in on open (its first focusable control) and Escape is wired through the
// shared `dismissStack` (via `useModalDismiss`, lib/useModalDismiss.ts)
// rather than the global App.tsx Escape handler — that handler's Escape
// branch already resets a pile of OTHER open-panel flags in one
// `setState`, and `closeActiveModal` firing there TOO would double-close
// on the SAME Escape the dismiss stack just consumed (it calls
// `stopPropagation` in the capture phase specifically so the two never
// double-react — see that file's doc).
//
// Focus-restore-on-close is NOT this component's job (F1, third review
// pass): `closeActiveModal` (store.ts) captured the opener when this modal
// (or a chain it swapped in from) first opened, and restores it — a
// per-component `document.activeElement` capture inside THIS modal's own
// mount effect used to race the modal it swapped in FROM, which by the
// time this effect ran had already had its focused element removed from
// the document.
import { useEffect, useId, useRef, type ReactNode } from "react";

import type { ColorVisionPref } from "../lib/colorVision.ts";
import { useModalDismiss } from "../lib/useModalDismiss.ts";
import { setColorVisionPref, useColorVision } from "../colorVision.ts";
import { closeActiveModal, useUi } from "../store.ts";
import { SettingsStorage } from "./SettingsStorage.tsx";
import { ThemePicker } from "./ThemePicker.tsx";
import { ThemeToggle } from "./ThemeToggle.tsx";
import { Tooltip } from "./Tooltip.tsx";

const close = (): void => closeActiveModal();

const COLOR_VISION_OPTIONS: Array<{ pref: ColorVisionPref; label: string; title: string }> = [
  { pref: "default", label: "Default", title: "Standard red/green diff colors" },
  {
    pref: "colorblind",
    label: "Color blind",
    title:
      "Blue/orange diff colors instead of red/green — easier to tell apart with deuteranopia or protanopia",
  },
];

/** Every element `role="dialog"` cares about for a focus trap. */
const FOCUSABLE = 'button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])';

const focusableIn = (root: HTMLElement): HTMLElement[] =>
  [...root.querySelectorAll<HTMLElement>(FOCUSABLE)].filter(
    (node) => !node.hasAttribute("disabled"),
  );

export const SettingsModal = (): ReactNode => {
  const open = useUi((state) => state.activeModal === "settings");
  const colorVisionPref = useColorVision((state) => state.pref);
  const dialogRef = useRef<HTMLDivElement | null>(null);
  const titleId = useId();

  // Escape, via the shared dismiss stack — see `useModalDismiss`'s own doc
  // for why this can no longer be a private `pushDismissible` call inline
  // here (C1, whole-batch review: the fix has to live somewhere a fourth
  // modal can't skip, not just be correct in the one place it already was).
  useModalDismiss("settings", true);

  useEffect(() => {
    if (!open) return undefined;
    const dialog = dialogRef.current;
    // Focus moves INTO the dialog on open (its first focusable control, the
    // close button) — the "trap while open" half of the modal contract.
    // Restoring focus on close is `closeActiveModal`'s job now, not this
    // effect's cleanup (see the file's own doc).
    focusableIn(dialog ?? document.body)[0]?.focus();

    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== "Tab" || !dialog) return;
      const nodes = focusableIn(dialog);
      if (nodes.length === 0) return;
      const first = nodes[0];
      const last = nodes[nodes.length - 1];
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
  }, [open]);

  if (!open) return null;

  return (
    <div className="settings-overlay">
      <button
        type="button"
        className="settings-backdrop"
        aria-label="Close settings"
        onClick={close}
      />
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        className="settings-dialog"
      >
        <header className="settings-dialog-header">
          <h2 id={titleId}>Settings</h2>
          <button
            type="button"
            className="btn btn-ghost"
            aria-label="Close settings"
            onClick={close}
          >
            ×
          </button>
        </header>
        <section className="settings-section">
          <h3>Theme</h3>
          {/* `.settings-section` is a column flex container, so a direct
              child stretches (the default `align-items: stretch`) to its
              full width — fine for the section itself, wrong for a
              segmented button group, whose OWN border is only meant to hug
              its buttons. Wrapping the group in this flex row absorbs that
              stretch instead: the row spans the section's width (no border
              of its own to show it), while `.theme-toggle`/`.tree-toggle`
              inside it, as a row child, sizes to its own content. */}
          <div className="settings-toggle-row">
            <ThemeToggle />
          </div>
          {/* The family picker is deliberately NOT wrapped: its swatch grids
              are meant to use the section's full width, and `.theme-picker`
              has no border of its own for that stretch to expose. */}
          <ThemePicker />
        </section>
        <section className="settings-section">
          <h3>Color vision</h3>
          <div className="settings-toggle-row">
            <div className="tree-toggle" role="group" aria-label="Color vision">
              {COLOR_VISION_OPTIONS.map((option) => (
                <Tooltip key={option.pref} content={option.title}>
                  <button
                    type="button"
                    className="tree-toggle-btn btn-toggle"
                    aria-pressed={colorVisionPref === option.pref}
                    onClick={() => setColorVisionPref(option.pref)}
                  >
                    {option.label}
                  </button>
                </Tooltip>
              ))}
            </div>
          </div>
          <p className="settings-hint">
            Recolors diff additions/deletions (and the status, checks, and review chips that reuse
            the same hues) from red/green to blue/orange — easier to tell apart with the common
            forms of red-green color blindness.
          </p>
        </section>
        <SettingsStorage />
      </div>
    </div>
  );
};
