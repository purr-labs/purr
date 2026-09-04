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
    expect(screen.getByTitle("Match system theme").getAttribute("aria-pressed")).toBe("true");
    expect(screen.getByTitle("Light theme").getAttribute("aria-pressed")).toBe("false");

    fireEvent.click(screen.getByTitle("Light theme"));
    expect(useTheme.getState().pref).toBe("light");
    expect(screen.getByTitle("Light theme").getAttribute("aria-pressed")).toBe("true");
    expect(localStorage.getItem("purr.theme")).toBe("light");

    fireEvent.click(screen.getByTitle("Dark theme"));
    expect(useTheme.getState().pref).toBe("dark");
    expect(screen.getByTitle("Dark theme").getAttribute("aria-pressed")).toBe("true");
    expect(localStorage.getItem("purr.theme")).toBe("dark");

    fireEvent.click(screen.getByTitle("Match system theme"));
    expect(useTheme.getState().pref).toBe("system");
    expect(localStorage.getItem("purr.theme")).toBe("system");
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
