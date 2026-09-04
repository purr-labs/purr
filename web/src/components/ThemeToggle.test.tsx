import { beforeEach, describe, expect, it } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";

import { setThemePref, useTheme } from "../theme.ts";
import { ThemeToggle } from "./ThemeToggle.tsx";

describe("ThemeToggle", () => {
  beforeEach(() => {
    localStorage.clear();
    setThemePref("system");
  });

  it("marks the active preference and cycles through all three on click", () => {
    render(<ThemeToggle />);
    expect(screen.getByLabelText("System").getAttribute("aria-pressed")).toBe("true");
    expect(screen.getByLabelText("Light").getAttribute("aria-pressed")).toBe("false");

    fireEvent.click(screen.getByLabelText("Light"));
    expect(useTheme.getState().pref).toBe("light");
    expect(screen.getByLabelText("Light").getAttribute("aria-pressed")).toBe("true");
    expect(localStorage.getItem("purr.theme")).toBe("light");

    fireEvent.click(screen.getByLabelText("Dark"));
    expect(useTheme.getState().pref).toBe("dark");
    expect(screen.getByLabelText("Dark").getAttribute("aria-pressed")).toBe("true");
    expect(localStorage.getItem("purr.theme")).toBe("dark");

    fireEvent.click(screen.getByLabelText("System"));
    expect(useTheme.getState().pref).toBe("system");
    expect(localStorage.getItem("purr.theme")).toBe("system");
  });

  it("shows the rich tooltip content on focus, matching the old title text", () => {
    render(<ThemeToggle />);
    fireEvent.focus(screen.getByLabelText("Light"));
    expect(screen.getByRole("tooltip").textContent).toBe("Light theme");
  });

  // Pins the segmented-control convention: every option is always visible,
  // and at any given time exactly one carries aria-pressed="true" (the
  // accent-filled current selection) — never zero, never more than one.
  it("keeps exactly one option pressed at a time, for every preference", () => {
    for (const pref of ["light", "dark", "system"] as const) {
      setThemePref(pref);
      const view = render(<ThemeToggle />);
      const pressed = view
        .getAllByRole("button")
        .filter((button) => button.getAttribute("aria-pressed") === "true");
      expect(pressed).toHaveLength(1);
      view.unmount();
    }
  });
});
