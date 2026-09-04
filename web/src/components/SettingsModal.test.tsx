import { beforeEach, describe, expect, it } from "vitest";
import { fireEvent, render, screen, within } from "@testing-library/react";

import { resetDismissStackForTests } from "../lib/dismissStack.ts";
import { setColorVisionPref, useColorVision } from "../colorVision.ts";
import { setThemePref } from "../theme.ts";
import { useUi } from "../store.ts";
import { SettingsModal } from "./SettingsModal.tsx";

describe("SettingsModal", () => {
  beforeEach(() => {
    localStorage.clear();
    resetDismissStackForTests();
    setThemePref("system");
    setColorVisionPref("default");
    useUi.setState({ settingsOpen: false });
  });

  it("renders nothing when closed", () => {
    render(<SettingsModal />);
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("is a labelled, modal dialog when open", () => {
    useUi.setState({ settingsOpen: true });
    render(<SettingsModal />);
    // `getByRole` with a `name` matches on the accessible name computed from
    // `aria-labelledby` — this fails to find anything if the dialog isn't
    // actually wired up to its heading.
    const dialog = screen.getByRole("dialog", { name: "Settings" });
    expect(dialog.getAttribute("aria-modal")).toBe("true");
  });

  it("moves focus into the dialog on open and restores it to the trigger on close", () => {
    const trigger = document.createElement("button");
    trigger.textContent = "open settings";
    document.body.append(trigger);
    trigger.focus();
    expect(document.activeElement).toBe(trigger);

    useUi.setState({ settingsOpen: true });
    const view = render(<SettingsModal />);
    // Focus lands inside the dialog (its first focusable — the close button).
    expect(screen.getByRole("dialog").contains(document.activeElement)).toBe(true);

    view.unmount();
    expect(document.activeElement).toBe(trigger);
    trigger.remove();
  });

  it("traps Tab within the dialog — Shift+Tab from the first control wraps to the last", () => {
    useUi.setState({ settingsOpen: true });
    render(<SettingsModal />);
    const dialog = screen.getByRole("dialog");
    const focusables = [...dialog.querySelectorAll("button")];
    expect(focusables.length).toBeGreaterThan(1);
    const first = focusables[0]!;
    const last = focusables[focusables.length - 1]!;

    first.focus();
    fireEvent.keyDown(dialog, { key: "Tab", shiftKey: true });
    expect(document.activeElement).toBe(last);

    last.focus();
    fireEvent.keyDown(dialog, { key: "Tab" });
    expect(document.activeElement).toBe(first);
  });

  it("closes on Escape via the shared dismiss stack", () => {
    useUi.setState({ settingsOpen: true });
    render(<SettingsModal />);
    expect(screen.getByRole("dialog")).toBeTruthy();
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", cancelable: true }));
    expect(useUi.getState().settingsOpen).toBe(false);
  });

  it("closes on the close button and on clicking the backdrop", () => {
    useUi.setState({ settingsOpen: true });
    const view = render(<SettingsModal />);
    fireEvent.click(
      within(screen.getByRole("dialog")).getByRole("button", { name: "Close settings" }),
    );
    expect(useUi.getState().settingsOpen).toBe(false);

    useUi.setState({ settingsOpen: true });
    view.rerender(<SettingsModal />);
    fireEvent.click(document.querySelector(".settings-backdrop")!);
    expect(useUi.getState().settingsOpen).toBe(false);
  });

  it("holds the theme control (reusing ThemeToggle) and the color-vision control", () => {
    useUi.setState({ settingsOpen: true });
    render(<SettingsModal />);
    fireEvent.click(screen.getByLabelText("Dark"));
    expect(localStorage.getItem("purr.theme")).toBe("dark");

    const colorBlindBtn = screen.getByRole("button", { name: "Color blind" });
    expect(colorBlindBtn.getAttribute("aria-pressed")).toBe("false");
    fireEvent.click(colorBlindBtn);
    expect(useColorVision.getState().pref).toBe("colorblind");
    expect(colorBlindBtn.getAttribute("aria-pressed")).toBe("true");
    expect(screen.getByRole("button", { name: "Default" }).getAttribute("aria-pressed")).toBe(
      "false",
    );
  });

  it("holds the theme family picker — both the light and dark swatch groups — below ThemeToggle", () => {
    useUi.setState({ settingsOpen: true });
    render(<SettingsModal />);
    expect(screen.getByRole("group", { name: "Light theme" })).toBeTruthy();
    expect(screen.getByRole("group", { name: "Dark theme" })).toBeTruthy();
  });

  // #4: the Theme and Color vision segmented groups stretched to the
  // dialog's full width, their border running past the last button — each
  // group is now wrapped in a `.settings-toggle-row` flex row so the
  // group itself (a row child) sizes to its buttons, not the section's
  // full column width. See `styles.test.ts` for the CSS-side pin.
  it("wraps the theme and color-vision groups each in their own flex row", () => {
    useUi.setState({ settingsOpen: true });
    render(<SettingsModal />);
    const dialog = screen.getByRole("dialog");
    const rows = dialog.querySelectorAll(".settings-toggle-row");
    expect(rows).toHaveLength(2);
    expect(rows[0]?.querySelector(".theme-toggle")).toBeTruthy();
    expect(rows[1]?.querySelector(".tree-toggle")).toBeTruthy();
    // The family picker's swatch grids are deliberately outside both rows.
    expect(dialog.querySelector(".settings-toggle-row .theme-picker")).toBeNull();
  });
});
