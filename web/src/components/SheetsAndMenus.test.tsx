import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";

import { fixtureRef, makeReview, makeSession, renderWithData, resetUi } from "../test/fixtures.tsx";
import { queryClient } from "../queryClient.ts";
import { reviewKey, sessionKey } from "../queries.ts";
import { useUi } from "../store.ts";
import { App } from "../App.tsx";
import { focusableIn } from "../lib/focusTrap.ts";
import { SearchPanel } from "./SearchPanel.tsx";
import { SettingsModal } from "./SettingsModal.tsx";
import { Help } from "./Help.tsx";
import { ReviewBar } from "./ReviewBar.tsx";
import { ScopeMenu } from "./ScopeMenu.tsx";

describe("Phase 6 — Base UI Sheets and Menus", () => {
  beforeEach(() => {
    resetUi();
    queryClient.clear();
    queryClient.setQueryData(sessionKey(fixtureRef), makeSession());
    queryClient.setQueryData(reviewKey(fixtureRef), makeReview());
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe("Search Sheet (s)", () => {
    it("opens with key 's' and closes with Escape", () => {
      renderWithData(<App />);
      expect(useUi.getState().searchPanelOpen).toBe(false);
      expect(screen.queryByPlaceholderText("Search…")).toBeNull();

      // Press 's' to open
      fireEvent.keyDown(document.body, { key: "s" });
      expect(useUi.getState().searchPanelOpen).toBe(true);
      expect(screen.getByPlaceholderText("Search…")).toBeTruthy();

      // Press 'Escape' to close
      fireEvent.keyDown(document, { key: "Escape" });
      expect(useUi.getState().searchPanelOpen).toBe(false);
      expect(screen.queryByPlaceholderText("Search…")).toBeNull();
    });

    it("has three line kinds segmented: Changed lines, + Context, Whole tree", () => {
      useUi.setState({ searchPanelOpen: true });
      renderWithData(<SearchPanel />);

      const group = screen.getByRole("group", { name: "Search lines" });
      expect(group).toBeTruthy();
      expect(screen.getByRole("radio", { name: "Changed lines" })).toBeTruthy();
      expect(screen.getByRole("radio", { name: "+ Context" })).toBeTruthy();
      expect(screen.getByRole("radio", { name: "Whole tree" })).toBeTruthy();
    });
  });

  describe("Settings Sheet (⌘,)", () => {
    it("opens with key '⌘,' and closes with Escape", () => {
      renderWithData(<App />);
      expect(useUi.getState().activeModal).toBeNull();
      expect(screen.queryByRole("dialog", { name: "Settings" })).toBeNull();

      // Press ⌘, to open
      fireEvent.keyDown(document.body, { key: ",", metaKey: true });
      expect(useUi.getState().activeModal).toBe("settings");
      expect(screen.getByRole("dialog", { name: "Settings" })).toBeTruthy();

      // Press Escape to close
      fireEvent.keyDown(document, { key: "Escape" });
      expect(useUi.getState().activeModal).toBeNull();
      expect(screen.queryByRole("dialog", { name: "Settings" })).toBeNull();
    });

    it("contains ThemeToggle, ThemePicker, and Color vision options", () => {
      useUi.setState({ activeModal: "settings" });
      renderWithData(<SettingsModal />);

      expect(screen.getByRole("group", { name: "Theme" })).toBeTruthy();
      expect(screen.getByRole("group", { name: "Light theme" })).toBeTruthy();
      expect(screen.getByRole("group", { name: "Dark theme" })).toBeTruthy();
      expect(screen.getByRole("group", { name: "Color vision" })).toBeTruthy();
      expect(screen.getByRole("button", { name: "Default" })).toBeTruthy();
      expect(screen.getByRole("button", { name: "Color blind" })).toBeTruthy();
    });
  });

  describe("Help Sheet (?)", () => {
    it("opens with key '?' and closes with Escape", () => {
      renderWithData(<App />);
      expect(useUi.getState().activeModal).toBeNull();
      expect(screen.queryByRole("dialog", { name: "Help" })).toBeNull();

      // Press '?' (shift+/) to open
      fireEvent.keyDown(document.body, { key: "?", shiftKey: true });
      expect(useUi.getState().activeModal).toBe("help");
      expect(screen.getByRole("dialog", { name: "Help" })).toBeTruthy();

      // Press Escape to close
      fireEvent.keyDown(document, { key: "Escape" });
      expect(useUi.getState().activeModal).toBeNull();
      expect(screen.queryByRole("dialog", { name: "Help" })).toBeNull();
    });

    it("renders sections and keys when active", () => {
      useUi.setState({ activeModal: "help" });
      renderWithData(<Help />);
      expect(screen.getByRole("dialog", { name: "Help" })).toBeTruthy();
      expect(screen.getByText("Keyboard")).toBeTruthy();
    });
  });

  describe("ReviewBar Sheet (⌘↵)", () => {
    it("opens with key '⌘↵' and closes with Escape", () => {
      renderWithData(<App />);
      expect(useUi.getState().drawerOpen).toBe(false);
      expect(screen.queryByRole("dialog", { name: "Review" })).toBeNull();

      // Press ⌘↵ to open
      fireEvent.keyDown(document.body, { key: "Enter", metaKey: true });
      expect(useUi.getState().drawerOpen).toBe(true);
      expect(screen.getByRole("dialog", { name: "Review" })).toBeTruthy();

      // Press Escape to close
      fireEvent.keyDown(document, { key: "Escape" });
      expect(useUi.getState().drawerOpen).toBe(false);
      expect(screen.queryByRole("dialog", { name: "Review" })).toBeNull();
    });

    it("does not open with '⌘↵' when searchPanelOpen is true or an activeModal is open", () => {
      renderWithData(<App />);
      expect(useUi.getState().drawerOpen).toBe(false);

      useUi.setState({ searchPanelOpen: true });
      fireEvent.keyDown(document.body, { key: "Enter", metaKey: true });
      expect(useUi.getState().drawerOpen).toBe(false);

      useUi.setState({ searchPanelOpen: false, activeModal: "settings" });
      fireEvent.keyDown(document.body, { key: "Enter", metaKey: true });
      expect(useUi.getState().drawerOpen).toBe(false);
    });

    it("has review submission actions and discard button", () => {
      useUi.setState({ drawerOpen: true });
      renderWithData(<ReviewBar />);

      expect(screen.getByRole("button", { name: "Approve" })).toBeTruthy();
      expect(screen.getByRole("button", { name: "Comment" })).toBeTruthy();
      expect(screen.getByRole("button", { name: "Request changes" })).toBeTruthy();
      expect(screen.getByRole("button", { name: "Discard pending review" })).toBeTruthy();
    });
  });

  describe("ScopeMenu keyboard navigation", () => {
    it("focuses first choice and navigates with Arrow keys", () => {
      const run1 = vi.fn();
      const run2 = vi.fn();
      const onClose = vi.fn();

      render(
        <ScopeMenu
          choices={[
            { key: "c1", label: "Choice 1", run: run1 },
            { key: "c2", label: "Choice 2", run: run2 },
          ]}
          onClose={onClose}
        />,
      );

      const menu = screen.getByRole("list", { name: "Choose a scope" });
      const buttons = menu.querySelectorAll("button");
      expect(buttons).toHaveLength(2);

      // ArrowDown navigates
      fireEvent.keyDown(menu, { key: "ArrowDown" });
      expect(document.activeElement).toBe(buttons[1]);

      // ArrowUp navigates back
      fireEvent.keyDown(menu, { key: "ArrowUp" });
      expect(document.activeElement).toBe(buttons[0]);

      // ArrowUp wraps
      fireEvent.keyDown(menu, { key: "ArrowUp" });
      expect(document.activeElement).toBe(buttons[1]);
    });
  });

  describe("Sheet focus traps and dismiss stack integration", () => {
    it("Help sheet traps focus on Tab", () => {
      useUi.setState({ activeModal: "help" });
      renderWithData(<Help />);
      const dialog = screen.getByRole("dialog", { name: "Help" });
      const focusables = focusableIn(dialog);
      expect(focusables.length).toBeGreaterThan(1);
      const first = focusables[0]!;
      const last = focusables[focusables.length - 1]!;

      last.focus();
      expect(document.activeElement).toBe(last);
      fireEvent.keyDown(document, { key: "Tab" });
      expect(document.activeElement).toBe(first);

      first.focus();
      expect(document.activeElement).toBe(first);
      fireEvent.keyDown(document, { key: "Tab", shiftKey: true });
      expect(document.activeElement).toBe(last);
    });

    it("SearchPanel traps focus on Tab", () => {
      useUi.setState({ searchPanelOpen: true });
      renderWithData(<SearchPanel />);
      const dialog = screen.getByRole("dialog", { name: "Search" });
      const focusables = focusableIn(dialog);
      expect(focusables.length).toBeGreaterThan(1);
      const first = focusables[0]!;
      const last = focusables[focusables.length - 1]!;

      last.focus();
      expect(document.activeElement).toBe(last);
      fireEvent.keyDown(document, { key: "Tab" });
      expect(document.activeElement).toBe(first);

      first.focus();
      expect(document.activeElement).toBe(first);
      fireEvent.keyDown(document, { key: "Tab", shiftKey: true });
      expect(document.activeElement).toBe(last);
    });

    it("ReviewBar traps focus on Tab", () => {
      useUi.setState({ drawerOpen: true });
      renderWithData(<ReviewBar />);
      const dialog = screen.getByRole("dialog", { name: "Review" });
      const focusables = focusableIn(dialog);
      expect(focusables.length).toBeGreaterThan(1);
      const first = focusables[0]!;
      const last = focusables[focusables.length - 1]!;

      last.focus();
      expect(document.activeElement).toBe(last);
      fireEvent.keyDown(document, { key: "Tab" });
      expect(document.activeElement).toBe(first);

      first.focus();
      expect(document.activeElement).toBe(first);
      fireEvent.keyDown(document, { key: "Tab", shiftKey: true });
      expect(document.activeElement).toBe(last);
    });

    it("SearchPanel is on the dismiss stack: tooltip peels first, panel peels second", () => {
      useUi.setState({ searchPanelOpen: true });
      renderWithData(<SearchPanel />);
      expect(screen.getByRole("dialog", { name: "Search" })).toBeTruthy();

      const helpBtn = screen.getByRole("button", { name: "Search syntax help" });
      fireEvent.focus(helpBtn);
      expect(screen.getByRole("tooltip")).toBeTruthy();

      // First Escape: closes tooltip only
      fireEvent.keyDown(document, { key: "Escape" });
      expect(screen.queryByRole("tooltip")).toBeNull();
      expect(useUi.getState().searchPanelOpen).toBe(true);

      // Second Escape: closes SearchPanel
      fireEvent.keyDown(document, { key: "Escape" });
      expect(useUi.getState().searchPanelOpen).toBe(false);
    });

    it("ReviewBar is on the dismiss stack: closes on Escape directly through dismissStack", () => {
      useUi.setState({ drawerOpen: true });
      renderWithData(<ReviewBar />);
      expect(screen.getByRole("dialog", { name: "Review" })).toBeTruthy();

      fireEvent.keyDown(document, { key: "Escape" });
      expect(useUi.getState().drawerOpen).toBe(false);
    });
  });
});
