import { beforeEach, describe, expect, it } from "vitest";
import { act, fireEvent, render, screen, within } from "@testing-library/react";

import { setColorVisionPref } from "../colorVision.ts";
import { DARK_FAMILIES, LIGHT_FAMILIES } from "../lib/themeFamilies.ts";
import { stubMatchMedia } from "../test/fixtures.tsx";
import { initTheme, setThemePref, useTheme } from "../theme.ts";
import { ThemePicker } from "./ThemePicker.tsx";

describe("ThemePicker", () => {
  beforeEach(() => {
    localStorage.clear();
    document.documentElement.removeAttribute("data-theme");
    document.documentElement.removeAttribute("data-theme-family");
    stubMatchMedia(false); // effective theme: light, unless a test overrides
    initTheme();
  });

  it("renders every light and dark family as its own swatch, with the right data attributes", () => {
    render(<ThemePicker />);
    const lightGroup = screen.getByRole("group", { name: "Light theme" });
    const darkGroup = screen.getByRole("group", { name: "Dark theme" });

    const lightButtons = within(lightGroup).getAllByRole("button");
    expect(lightButtons).toHaveLength(LIGHT_FAMILIES.length);
    for (const family of LIGHT_FAMILIES) {
      const button = within(lightGroup).getByRole("button", { name: family.name });
      expect(button.getAttribute("data-theme")).toBe("light");
      expect(button.getAttribute("data-theme-family")).toBe(family.id);
    }

    const darkButtons = within(darkGroup).getAllByRole("button");
    expect(darkButtons).toHaveLength(DARK_FAMILIES.length);
    for (const family of DARK_FAMILIES) {
      const button = within(darkGroup).getByRole("button", { name: family.name });
      expect(button.getAttribute("data-theme")).toBe("dark");
      expect(button.getAttribute("data-theme-family")).toBe(family.id);
    }
  });

  it("aria-pressed reflects the current store picks, one per group", () => {
    render(<ThemePicker />);
    const lightGroup = screen.getByRole("group", { name: "Light theme" });
    const darkGroup = screen.getByRole("group", { name: "Dark theme" });

    expect(
      within(lightGroup).getByRole("button", { name: "Purr Light" }).getAttribute("aria-pressed"),
    ).toBe("true");
    expect(
      within(darkGroup).getByRole("button", { name: "Purr Dark" }).getAttribute("aria-pressed"),
    ).toBe("true");
    // Nothing else in either group is pressed.
    for (const group of [lightGroup, darkGroup]) {
      const pressed = within(group)
        .getAllByRole("button")
        .filter((button) => button.getAttribute("aria-pressed") === "true");
      expect(pressed).toHaveLength(1);
    }
  });

  it("clicking a light swatch calls setLightFamily and updates aria-pressed and the DOM attribute", () => {
    render(<ThemePicker />);
    const lightGroup = screen.getByRole("group", { name: "Light theme" });
    fireEvent.click(within(lightGroup).getByRole("button", { name: "Paper" }));

    expect(useTheme.getState().lightFamily).toBe("paper");
    expect(
      within(lightGroup).getByRole("button", { name: "Paper" }).getAttribute("aria-pressed"),
    ).toBe("true");
    expect(
      within(lightGroup).getByRole("button", { name: "GitHub Light" }).getAttribute("aria-pressed"),
    ).toBe("false");
    // Effective theme is light, so the DOM attribute follows immediately.
    expect(document.documentElement.dataset.themeFamily).toBe("paper");
  });

  it("clicking a dark swatch calls setDarkFamily and updates aria-pressed, regardless of the effective mode", () => {
    render(<ThemePicker />);
    const darkGroup = screen.getByRole("group", { name: "Dark theme" });
    fireEvent.click(within(darkGroup).getByRole("button", { name: "Nord" }));

    expect(useTheme.getState().darkFamily).toBe("nord");
    expect(
      within(darkGroup).getByRole("button", { name: "Nord" }).getAttribute("aria-pressed"),
    ).toBe("true");
  });

  it("the group not in effect still updates the stored pick without changing data-theme-family", () => {
    // Effective theme is light (stubbed above); the dark group is "not in
    // effect" but must still be clickable and record the pick.
    render(<ThemePicker />);
    expect(document.documentElement.dataset.theme).toBe("light");
    const before = document.documentElement.dataset.themeFamily;

    const darkGroup = screen.getByRole("group", { name: "Dark theme" });
    fireEvent.click(within(darkGroup).getByRole("button", { name: "Mocha" }));

    expect(useTheme.getState().darkFamily).toBe("mocha");
    // The light-effective DOM attribute is unchanged by a dark-group pick.
    expect(document.documentElement.dataset.themeFamily).toBe(before);

    // Flipping the mode reveals the stored pick.
    setThemePref("dark");
    expect(document.documentElement.dataset.themeFamily).toBe("mocha");
  });

  it("both groups are clickable when the effective mode is dark", () => {
    localStorage.clear();
    document.documentElement.removeAttribute("data-theme");
    document.documentElement.removeAttribute("data-theme-family");
    stubMatchMedia(true); // effective theme: dark
    initTheme();
    render(<ThemePicker />);
    expect(document.documentElement.dataset.theme).toBe("dark");

    const lightGroup = screen.getByRole("group", { name: "Light theme" });
    const darkGroup = screen.getByRole("group", { name: "Dark theme" });

    fireEvent.click(within(lightGroup).getByRole("button", { name: "Latte" }));
    expect(useTheme.getState().lightFamily).toBe("latte");
    // Effective theme is dark, so the light pick doesn't touch the DOM attribute.
    expect(document.documentElement.dataset.themeFamily).not.toBe("latte");

    fireEvent.click(within(darkGroup).getByRole("button", { name: "Tokyo Night" }));
    expect(useTheme.getState().darkFamily).toBe("tokyo-night");
    expect(document.documentElement.dataset.themeFamily).toBe("tokyo-night");
  });

  it("explains that community themes are adapted for review", () => {
    render(<ThemePicker />);
    expect(screen.getByText(/community themes.*contrast/i)).toBeTruthy();
  });

  it("shows the hint that each mode keeps its own pick", () => {
    render(<ThemePicker />);
    expect(screen.getByText(/each mode keeps its own pick/i)).toBeTruthy();
  });

  it("every swatch carries data-color-vision, tracking the live pref", () => {
    render(<ThemePicker />);
    const swatches = screen.getAllByRole("button");
    expect(swatches.length).toBe(LIGHT_FAMILIES.length + DARK_FAMILIES.length);
    for (const swatch of swatches) expect(swatch.getAttribute("data-color-vision")).toBe("default");

    act(() => setColorVisionPref("colorblind"));
    for (const swatch of swatches) {
      expect(swatch.getAttribute("data-color-vision")).toBe("colorblind");
    }

    act(() => setColorVisionPref("default"));
    for (const swatch of swatches) expect(swatch.getAttribute("data-color-vision")).toBe("default");
  });
});
